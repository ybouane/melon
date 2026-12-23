// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// See melon_url_loader_factory.h for the contract. The per-request MelonURLLoader is an internal
// detail kept in this translation unit. It speaks the Core framing protocol over a unix socket:
//
//   request:  [u32be headLen][head JSON {method,url,headers,bodyLen}][body bytes]
//   response: [u32be headLen][head JSON {status,headers}] then [u32be len][bytes]… ; a [u32be 0]
//             frame terminates the body (the event downlink streams chunks until the socket closes).
//
// Everything runs on the browser IO thread (where net sockets are serviceable). The loader owns
// itself and deletes on completion or when either mojo endpoint disconnects.

#include "melon/embedder/melon_url_loader_factory.h"

#include <cstdint>
#include <cstdlib>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "build/build_config.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/no_destructor.h"
#include "base/supports_user_data.h"
#include "base/synchronization/lock.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/strcat.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/stringprintf.h"
#include "base/task/sequenced_task_runner.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/web_contents.h"
#include "mojo/public/cpp/bindings/receiver.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/system/data_pipe.h"
#include "mojo/public/cpp/system/simple_watcher.h"
#include "net/base/io_buffer.h"
#include "net/base/net_errors.h"
#include "net/http/http_request_headers.h"
#include "net/http/http_response_headers.h"
#include "net/http/http_util.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "base/byte_size.h"
#include "services/network/public/cpp/resource_request_body.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "url/gurl.h"

#if BUILDFLAG(IS_WIN)
#include "melon/embedder/core_pipe_client_win.h"
#else
#include "net/socket/unix_domain_client_socket_posix.h"
#endif

namespace melon {

namespace {

// The link to the Core: a unix-domain socket, and a named pipe on Windows.
#if BUILDFLAG(IS_WIN)
using CoreSocket = CorePipeClient;
#else
using CoreSocket = net::UnixDomainClientSocket;
#endif

constexpr int kReadSize = 64 * 1024;
constexpr uint32_t kPipeCapacity = 256 * 1024;

std::string JsonEscape(std::string_view s) {
  std::string out;
  out.reserve(s.size() + 2);
  for (char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (static_cast<unsigned char>(c) < 0x20) {
          base::StringAppendF(&out, "\\u%04x", static_cast<unsigned int>(c) & 0xff);
        } else {
          out += c;
        }
    }
  }
  return out;
}

void WriteU32BE(std::string& s, size_t off, uint32_t v) {
  s[off] = static_cast<char>((v >> 24) & 0xff);
  s[off + 1] = static_cast<char>((v >> 16) & 0xff);
  s[off + 2] = static_cast<char>((v >> 8) & 0xff);
  s[off + 3] = static_cast<char>(v & 0xff);
}

uint32_t ReadU32BE(const std::string& s, size_t off) {
  return (static_cast<uint32_t>(static_cast<uint8_t>(s[off])) << 24) |
         (static_cast<uint32_t>(static_cast<uint8_t>(s[off + 1])) << 16) |
         (static_cast<uint32_t>(static_cast<uint8_t>(s[off + 2])) << 8) |
         static_cast<uint32_t>(static_cast<uint8_t>(s[off + 3]));
}

// A single melon:// request. Owns itself; deletes on completion / disconnect.
class MelonURLLoader : public network::mojom::URLLoader {
 public:
  static void Start(const std::string& socket_path,
                    const network::ResourceRequest& request,
                    mojo::PendingReceiver<network::mojom::URLLoader> loader,
                    mojo::PendingRemote<network::mojom::URLLoaderClient> client,
                    const std::string& context) {
    new MelonURLLoader(socket_path, request, std::move(loader), std::move(client), context);
  }

  MelonURLLoader(const MelonURLLoader&) = delete;
  MelonURLLoader& operator=(const MelonURLLoader&) = delete;

  // network::mojom::URLLoader (a relay; redirects/priority are not used):
  void FollowRedirect(network::HttpRequestHeadersUpdateParams,
                      const std::optional<GURL>&) override {}
  void SetPriority(net::RequestPriority, int32_t) override {}

 private:
  MelonURLLoader(const std::string& socket_path,
                 const network::ResourceRequest& request,
                 mojo::PendingReceiver<network::mojom::URLLoader> loader,
                 mojo::PendingRemote<network::mojom::URLLoaderClient> client,
                 const std::string& context)
      : receiver_(this, std::move(loader)), client_(std::move(client)) {
    receiver_.set_disconnect_handler(base::BindOnce(
        &MelonURLLoader::OnMojoDisconnect, base::Unretained(this)));
    client_.set_disconnect_handler(base::BindOnce(
        &MelonURLLoader::OnMojoDisconnect, base::Unretained(this)));

    const std::string body = ExtractBody(request);
    const std::string head = BuildHead(request, body.size(), context);
    std::string frame;
    frame.resize(4);
    WriteU32BE(frame, 0, static_cast<uint32_t>(head.size()));
    frame += head;
    frame += body;
    const size_t frame_size = frame.size();
    write_buf_ = base::MakeRefCounted<net::DrainableIOBuffer>(
        base::MakeRefCounted<net::StringIOBuffer>(std::move(frame)), frame_size);
    read_buf_ = base::MakeRefCounted<net::IOBufferWithSize>(kReadSize);

    socket_path_ = socket_path;
    StartConnect();
  }

  void StartConnect() {
    socket_ = std::make_unique<CoreSocket>(
        socket_path_, /*use_abstract_namespace=*/false);
    int rc = socket_->Connect(base::BindOnce(&MelonURLLoader::OnConnect,
                                             weak_factory_.GetWeakPtr()));
    if (rc != net::ERR_IO_PENDING) {
      PostSelf(base::BindOnce(&MelonURLLoader::OnConnect,
                              weak_factory_.GetWeakPtr(), rc));
    }
  }

  ~MelonURLLoader() override = default;

  static std::string ExtractBody(const network::ResourceRequest& request) {
    std::string body;
    if (request.request_body) {
      for (const auto& el : *request.request_body->elements()) {
        if (el.type() == network::DataElement::Tag::kBytes) {
          base::span<const uint8_t> b = el.As<network::DataElementBytes>().bytes();
          body.append(reinterpret_cast<const char*>(b.data()), b.size());
        }
      }
    }
    return body;
  }

  static std::string BuildHead(const network::ResourceRequest& request,
                               size_t body_len, const std::string& context) {
    const GURL& url = request.url;
    std::string path_and_query(url.path());
    if (url.has_query()) {
      path_and_query += "?";
      path_and_query += std::string(url.query());
    }
    // The UNFORGEABLE identity of the requesting page: its origin (e.g. "melon://terminal"). The renderer
    // cannot spoof this (Chromium sets request_initiator), so the Core gates capabilities on it. A top-level head field — NOT a request header — so in-page JS can never inject/override it.
    std::string origin = request.request_initiator
                             ? request.request_initiator->Serialize()
                             : std::string();
    std::string h =
        base::StrCat({"{\"method\":\"", JsonEscape(request.method),
                      // What tells the Core this is Melon itself (SetCoreToken).
                      "\",\"token\":\"", JsonEscape(CoreToken()),
                      "\",\"url\":\"", JsonEscape(path_and_query),
                      "\",\"origin\":\"", JsonEscape(origin),
                      // The page's context (its Space, theme), from the shell: like the origin, out of the page's reach.
                      "\",\"context\":\"", JsonEscape(context),
                      "\",\"bodyLen\":", base::NumberToString(body_len),
                      ",\"headers\":{"});
    bool first = true;
    for (net::HttpRequestHeaders::Iterator it(request.headers); it.GetNext();) {
      if (!first) h += ",";
      first = false;
      h += base::StrCat({"\"", JsonEscape(it.name()), "\":\"",
                         JsonEscape(it.value()), "\""});
    }
    h += "}}";
    return h;
  }

  static void PostSelf(base::OnceClosure cb) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(FROM_HERE,
                                                             std::move(cb));
  }

  void OnConnect(int rc) {
    if (rc != net::OK) {
      // The Core isn't listening yet (Melon just started, or the Core is restarting): wait for it rather than show
      // Chrome's "can't be reached" page, which a tool tab then had to reload from. About 15 s, then give up.
      if (++connect_attempts_ <= kConnectRetries) {
        socket_.reset();
        base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
            FROM_HERE, base::BindOnce(&MelonURLLoader::StartConnect, weak_factory_.GetWeakPtr()),
            base::Milliseconds(250));
        return;
      }
      Finish(net::ERR_CONNECTION_FAILED);
      return;
    }
    DoWrite();
  }

  void DoWrite() {
    net::NetworkTrafficAnnotationTag annotation =
        net::DefineNetworkTrafficAnnotation("melon_core_socket", R"cfg(
          semantics {
            sender: "Melon engine melon scheme"
            description:
              "Relays melon page and RPC requests to the local Melon Core process over a unix "
              "domain socket. Never leaves the machine; no network is involved."
            trigger: "Loading a melon app page or its fetch/XHR to the in-app RPC endpoints."
            data: "The in-app request path, headers, and body such as terminal input or RPC params."
            destination: LOCAL
          }
          policy {
            cookies_allowed: NO
            setting: "Internal to Melon; cannot be disabled."
            policy_exception_justification: "Not implemented."
          })cfg");
    while (write_buf_->BytesRemaining() > 0) {
      int rc = socket_->Write(
          write_buf_.get(), write_buf_->BytesRemaining(),
          base::BindOnce(&MelonURLLoader::OnWrite, weak_factory_.GetWeakPtr()),
          annotation);
      if (rc == net::ERR_IO_PENDING) return;
      if (rc <= 0) {
        Finish(net::ERR_FAILED);
        return;
      }
      write_buf_->DidConsume(rc);
    }
    DoRead();
  }

  void OnWrite(int rc) {
    if (rc <= 0) {
      Finish(net::ERR_FAILED);
      return;
    }
    write_buf_->DidConsume(rc);
    DoWrite();
  }

  void DoRead() {
    if (reading_paused_ || body_complete_) return;
    int rc = socket_->Read(
        read_buf_.get(), kReadSize,
        base::BindOnce(&MelonURLLoader::OnRead, weak_factory_.GetWeakPtr()));
    if (rc != net::ERR_IO_PENDING) {
      PostSelf(base::BindOnce(&MelonURLLoader::OnRead,
                              weak_factory_.GetWeakPtr(), rc));
    }
  }

  void OnRead(int rc) {
    if (rc < 0) {
      Finish(net::ERR_FAILED);
      return;
    }
    if (rc == 0) {  // peer closed the socket
      if (!response_started_) {
        Finish(net::ERR_FAILED);
        return;
      }
      body_complete_ = true;
      FlushOutbox();
      return;
    }
    inbox_.append(read_buf_->data(), rc);
    auto weak = weak_factory_.GetWeakPtr();
    if (!ParseBuffer()) return;  // ParseBuffer aborted us on a protocol error
    if (!weak) return;
    FlushOutbox();
    if (!weak) return;
    if (!reading_paused_ && !body_complete_) DoRead();
  }

  // Consume whole frames from inbox_; append body bytes to outbox_. Returns false if it aborted.
  bool ParseBuffer() {
    size_t pos = 0;
    for (;;) {
      if (!response_started_) {
        if (inbox_.size() - pos < 4) break;
        uint32_t hlen = ReadU32BE(inbox_, pos);
        if (inbox_.size() - pos < 4 + static_cast<size_t>(hlen)) break;
        std::string head_json = inbox_.substr(pos + 4, hlen);
        pos += 4 + hlen;
        if (!OnResponseHead(head_json)) return false;  // sets response_started_
      } else {
        if (inbox_.size() - pos < 4) break;
        uint32_t clen = ReadU32BE(inbox_, pos);
        if (clen == 0) {
          pos += 4;
          body_complete_ = true;
          break;
        }
        if (inbox_.size() - pos < 4 + static_cast<size_t>(clen)) break;
        outbox_.append(inbox_, pos + 4, clen);
        pos += 4 + clen;
      }
    }
    if (pos > 0) inbox_.erase(0, pos);
    return true;
  }

  bool OnResponseHead(const std::string& head_json) {
    std::optional<base::Value> parsed =
        base::JSONReader::Read(head_json, base::JSON_PARSE_RFC);
    if (!parsed || !parsed->is_dict()) {
      Finish(net::ERR_FAILED);
      return false;
    }
    const auto& dict = parsed->GetDict();
    int status = dict.FindInt("status").value_or(200);
    std::string raw = base::StringPrintf("HTTP/1.1 %d Melon\r\n", status);
    if (const auto* headers = dict.FindDict("headers")) {
      for (const auto kv : *headers) {
        if (kv.second.is_string()) {
          raw += base::StrCat({kv.first, ": ", kv.second.GetString(), "\r\n"});
        }
      }
    }
    raw += "\r\n";

    auto head = network::mojom::URLResponseHead::New();
    head->headers = base::MakeRefCounted<net::HttpResponseHeaders>(
        net::HttpUtil::AssembleRawHeaders(raw));
    head->headers->GetMimeType(&head->mime_type);
    head->headers->GetCharset(&head->charset);
    // Reflect a real Content-Length when the Core sent one (static files, clips, range responses) so the
    // media stack can seek <video>/<audio>; -1 only for the unbounded streams (the event downlink).
    head->content_length = -1;
    if (std::optional<std::string> cl = head->headers->GetNormalizedHeader("Content-Length")) {
      int64_t n = 0;
      if (base::StringToInt64(*cl, &n)) head->content_length = n;
    }

    mojo::ScopedDataPipeConsumerHandle consumer;
    if (mojo::CreateDataPipe(kPipeCapacity, producer_, consumer) !=
        MOJO_RESULT_OK) {
      Finish(net::ERR_FAILED);
      return false;
    }
    producer_watcher_ = std::make_unique<mojo::SimpleWatcher>(
        FROM_HERE, mojo::SimpleWatcher::ArmingPolicy::MANUAL,
        base::SequencedTaskRunner::GetCurrentDefault());
    producer_watcher_->Watch(
        producer_.get(), MOJO_HANDLE_SIGNAL_WRITABLE,
        base::BindRepeating(&MelonURLLoader::OnProducerWritable,
                            base::Unretained(this)));

    response_started_ = true;
    client_->OnReceiveResponse(std::move(head), std::move(consumer),
                               std::nullopt);
    return true;
  }

  void OnProducerWritable(MojoResult result) {
    if (result != MOJO_RESULT_OK) {
      Finish(net::ERR_ABORTED);
      return;
    }
    FlushOutbox();
  }

  void FlushOutbox() {
    while (!outbox_.empty()) {
      size_t written = 0;
      MojoResult r = producer_->WriteData(base::as_byte_span(outbox_),
                                          MOJO_WRITE_DATA_FLAG_NONE, written);
      if (r == MOJO_RESULT_OK) {
        if (written == 0) break;
        body_written_ += written;
        outbox_.erase(0, written);
      } else if (r == MOJO_RESULT_SHOULD_WAIT) {
        reading_paused_ = true;
        // ArmOrNotify, not Arm: the page may have read in the meantime, and a plain Arm() then fails without ever
        // calling back, which left large downloads and videos stuck partway.
        producer_watcher_->ArmOrNotify();
        return;
      } else {
        Finish(net::ERR_ABORTED);  // consumer (page) went away
        return;
      }
    }
    if (body_complete_) {
      producer_watcher_.reset();
      producer_.reset();  // closes the pipe → client observes EOF
      Finish(net::OK);
      return;
    }
    if (reading_paused_) {
      reading_paused_ = false;
      DoRead();
    }
  }

  void OnMojoDisconnect() { Finish(net::ERR_ABORTED); }

  void Finish(int net_error) {
    if (finished_) return;
    finished_ = true;
    if (client_) {
      network::URLLoaderCompletionStatus status(net_error);
      // SimpleURLLoader checks the length it received against this.
      status.decoded_body_length = base::ByteSize(body_written_);
      client_->OnComplete(status);
    }
    delete this;
  }

  uint64_t body_written_ = 0;
  mojo::Receiver<network::mojom::URLLoader> receiver_;
  mojo::Remote<network::mojom::URLLoaderClient> client_;
  std::unique_ptr<CoreSocket> socket_;
  std::string socket_path_;
  int connect_attempts_ = 0;
  static constexpr int kConnectRetries = 60;

  scoped_refptr<net::DrainableIOBuffer> write_buf_;
  scoped_refptr<net::IOBufferWithSize> read_buf_;

  std::string inbox_;   // unparsed response bytes from the socket
  std::string outbox_;  // body bytes awaiting the data pipe

  mojo::ScopedDataPipeProducerHandle producer_;
  std::unique_ptr<mojo::SimpleWatcher> producer_watcher_;

  bool response_started_ = false;
  bool body_complete_ = false;
  bool reading_paused_ = false;
  bool finished_ = false;

  base::WeakPtrFactory<MelonURLLoader> weak_factory_{this};
};

}  // namespace

// static
mojo::PendingRemote<network::mojom::URLLoaderFactory>
MelonURLLoaderFactory::Create(int64_t page_key, std::optional<url::Origin> initiator) {
  mojo::PendingRemote<network::mojom::URLLoaderFactory> remote;
  auto receiver = remote.InitWithNewPipeAndPassReceiver();
  content::GetIOThreadTaskRunner({})->PostTask(
      FROM_HERE,
      base::BindOnce(&MelonURLLoaderFactory::CreateOnIO, std::move(receiver), page_key, std::move(initiator)));
  return remote;
}

// static
void MelonURLLoaderFactory::CreateOnIO(
    mojo::PendingReceiver<network::mojom::URLLoaderFactory> receiver, int64_t page_key,
    std::optional<url::Origin> initiator) {
  // Self-owned: SelfDeletingURLLoaderFactory deletes itself when all receivers disconnect.
  auto* factory = base::MakeSelfDeleting<MelonURLLoaderFactory>(std::move(receiver));
  factory->set_page_key(page_key);
  factory->set_initiator(std::move(initiator));
}

MelonURLLoaderFactory::MelonURLLoaderFactory(
    mojo::PendingReceiver<network::mojom::URLLoaderFactory> factory_receiver,
    base::SelfDeletingPassKey key)
    : network::SelfDeletingURLLoaderFactory(std::move(factory_receiver), key) {
  const char* s = std::getenv("MELON_SOCK");
  socket_path_ = s ? s : "";
}

MelonURLLoaderFactory::~MelonURLLoaderFactory() = default;

void MelonURLLoaderFactory::CreateLoaderAndStart(
    mojo::PendingReceiver<network::mojom::URLLoader> loader,
    int32_t /*request_id*/,
    uint32_t /*options*/,
    const network::ResourceRequest& request,
    mojo::PendingRemote<network::mojom::URLLoaderClient> client,
    const net::MutableNetworkTrafficAnnotationTag& /*traffic_annotation*/) {
  // A factory made for one page's origin relays only what that origin asks for: the origin is what the Core trusts,
  // and a compromised renderer may name another in its request.
  const bool wrong_initiator = initiator_ && request.request_initiator &&
                               !request.request_initiator->IsSameOriginWith(*initiator_);
  if (socket_path_.empty() || wrong_initiator) {
    mojo::Remote<network::mojom::URLLoaderClient> c(std::move(client));
    c->OnComplete(network::URLLoaderCompletionStatus(net::ERR_FAILED));
    return;
  }
  // Read at request time: a page's context can change while it's open (its theme; a tab moved to another Space).
  MelonURLLoader::Start(socket_path_, request, std::move(loader),
                        std::move(client), PageContext(page_key_));
}

// ── The shell's token ──

namespace {

base::Lock& TokenLock() {
  static base::NoDestructor<base::Lock> lock;
  return *lock;
}

std::string& Token() {
  static base::NoDestructor<std::string> token;
  return *token;
}

}  // namespace

void SetCoreToken(const std::string& token) {
  base::AutoLock hold(TokenLock());
  Token() = token;
}

std::string CoreToken() {
  base::AutoLock hold(TokenLock());
  return Token();
}

// ── Page context ──────────────────────────────────────────────────────────────────────────────────────

namespace {

base::Lock& ContextLock() {
  static base::NoDestructor<base::Lock> lock;
  return *lock;
}

std::map<int64_t, std::string>& Contexts() {
  static base::NoDestructor<std::map<int64_t, std::string>> map;
  return *map;
}

// A WebContents' key; its context goes when the WebContents does.
class PageKeyData : public base::SupportsUserData::Data {
 public:
  explicit PageKeyData(int64_t key) : key(key) {}
  ~PageKeyData() override {
    base::AutoLock hold(ContextLock());
    Contexts().erase(key);
  }
  const int64_t key;
};

const char kPageKeyData[] = "melon-page-key";

}  // namespace

int64_t PageKeyFor(content::WebContents* contents) {
  if (!contents) {
    return 0;
  }
  if (auto* d = static_cast<PageKeyData*>(contents->GetUserData(kPageKeyData))) {
    return d->key;
  }
  static int64_t next = 0;
  const int64_t key = ++next;
  contents->SetUserData(kPageKeyData, std::make_unique<PageKeyData>(key));
  return key;
}

void SetPageContext(content::WebContents* contents, const std::string& json) {
  const int64_t key = PageKeyFor(contents);
  if (!key) {
    return;
  }
  base::AutoLock hold(ContextLock());
  if (json.empty()) {
    Contexts().erase(key);
  } else {
    Contexts()[key] = json;
  }
}

std::string PageContext(int64_t page_key) {
  if (!page_key) {
    return std::string();
  }
  base::AutoLock hold(ContextLock());
  auto it = Contexts().find(page_key);
  return it == Contexts().end() ? std::string() : it->second;
}

}  // namespace melon
