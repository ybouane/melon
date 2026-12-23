#include "melon/desktop_shell/shell/downloads.h"

#include <vector>

#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "build/build_config.h"
#include "components/download/public/common/download_url_parameters.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "ui/base/clipboard/clipboard_buffer.h"
#include "ui/base/clipboard/file_info.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "base/base64.h"
#include "base/files/file_util.h"
#include "base/strings/string_number_conversions.h"
#include "third_party/boringssl/src/include/openssl/md5.h"
#include "base/memory/ref_counted.h"
#include "base/strings/string_util.h"
#include "base/strings/stringprintf.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/download/download_prefs.h"
#include "chrome/browser/download/drag_download_item.h"
#include "chrome/browser/icon_manager.h"
#include "chrome/browser/image_decoder/image_decoder.h"
#include "net/base/filename_util.h"
#include "skia/ext/image_operations.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/image/image.h"
#include "chrome/browser/platform_util.h"
#include "chrome/browser/profiles/profile.h"
#include "components/download/public/common/download_danger_type.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <windows.applicationmodel.datatransfer.h>
#include <windows.foundation.collections.h>
#include <windows.storage.h>
#include <wrl/client.h>
#include <wrl/implements.h>

#include "base/win/core_winrt_util.h"
#include "base/win/post_async_results.h"
#include "base/win/scoped_hstring.h"
#include "chrome/browser/webshare/win/show_share_ui_for_window_operation.h"
#include "ui/views/win/hwnd_util.h"
#include "ui/aura/window_tree_host.h"
#include "ui/aura/window.h"
#else
#include <fcntl.h>

#include "base/environment.h"
#include "base/nix/xdg_util.h"
#include "base/time/time.h"
#include "base/files/scoped_file.h"
#include "base/posix/eintr_wrapper.h"
#include "base/strings/escape.h"
#include "components/dbus/thread_linux/dbus_thread_linux.h"
#include "components/dbus/utils/variant.h"
#include "components/dbus/xdg/request.h"
#include "dbus/bus.h"
#include "dbus/object_path.h"
#include "dbus/object_proxy.h"
#endif

namespace melon {
namespace {

const char* StateOf(download::DownloadItem* item) {
  switch (item->GetState()) {
    case download::DownloadItem::IN_PROGRESS:
      return item->IsPaused() ? "paused" : "active";
    case download::DownloadItem::COMPLETE:
      return "done";
    case download::DownloadItem::CANCELLED:
      return "cancelled";
    case download::DownloadItem::INTERRUPTED:
      return "failed";
    default:
      return "failed";
  }
}

// A row's picture as a data: URL (macOS DownloadThumbnails: the file's thumbnail, else its icon).
std::string DataURL(const SkBitmap& bitmap) {
  std::optional<std::vector<uint8_t>> png = gfx::PNGCodec::EncodeBGRASkBitmap(bitmap, /*discard_transparency=*/false);
  return png ? "data:image/png;base64," + base::Base64Encode(*png) : std::string();
}

constexpr int kThumbnail = 68;

#if !BUILDFLAG(IS_WIN)
SkBitmap Fitted(const SkBitmap& image) {
  if (image.isNull() || std::max(image.width(), image.height()) <= kThumbnail) {
    return image;
  }
  const float scale = static_cast<float>(kThumbnail) / std::max(image.width(), image.height());
  return skia::ImageOperations::Resize(image, skia::ImageOperations::RESIZE_LANCZOS3,
                                       std::max(1, static_cast<int>(image.width() * scale)),
                                       std::max(1, static_cast<int>(image.height() * scale)));
}
#endif

void IconThumbnail(const base::FilePath& path,
                   base::CancelableTaskTracker* tracker,
                   base::OnceCallback<void(const std::string&)> done) {
  g_browser_process->icon_manager()->LoadIcon(
      path, IconLoader::LARGE, 1.0f,
      base::BindOnce(
          [](base::OnceCallback<void(const std::string&)> done, gfx::Image icon) {
            std::move(done).Run(icon.IsEmpty() ? std::string() : DataURL(*icon.ToSkBitmap()));
          },
          std::move(done)),
      tracker);
}

#if BUILDFLAG(IS_WIN)
// The shell's thumbnail (pictures, video, PDFs with a handler) or the file's icon, 32-bit with alpha.
std::string ShellThumbnail(const base::FilePath& path) {
  Microsoft::WRL::ComPtr<IShellItemImageFactory> factory;
  if (FAILED(::SHCreateItemFromParsingName(path.value().c_str(), nullptr, IID_PPV_ARGS(&factory)))) {
    return std::string();
  }
  HBITMAP handle = nullptr;
  if (FAILED(factory->GetImage(SIZE{kThumbnail, kThumbnail}, SIIGBF_RESIZETOFIT, &handle)) || !handle) {
    return std::string();
  }
  BITMAP info = {};
  ::GetObject(handle, sizeof(info), &info);
  SkBitmap bitmap;
  std::string url;
  if (info.bmWidth > 0 && info.bmHeight > 0 &&
      bitmap.tryAllocPixels(SkImageInfo::Make(info.bmWidth, info.bmHeight, kBGRA_8888_SkColorType, kPremul_SkAlphaType))) {
    BITMAPINFO header = {};
    header.bmiHeader = {sizeof(BITMAPINFOHEADER), info.bmWidth, -info.bmHeight, 1, 32, BI_RGB};
    HDC screen = ::GetDC(nullptr);
    if (::GetDIBits(screen, handle, 0, info.bmHeight, bitmap.getPixels(), &header, DIB_RGB_COLORS)) {
      url = DataURL(bitmap);
    }
    ::ReleaseDC(nullptr, screen);
  }
  ::DeleteObject(handle);
  return url;
}
#else
// A thumbnail the desktop already made (freedesktop thumbnail cache: videos, PDFs, documents).
std::string CachedThumbnail(const base::FilePath& path) {
  // The freedesktop thumbnail cache names a file's picture by the MD5 of its address.
  const std::string uri = net::FilePathToFileURL(path).spec();
  uint8_t digest[MD5_DIGEST_LENGTH];
  MD5(reinterpret_cast<const uint8_t*>(uri.data()), uri.size(), digest);
  const std::string name = base::HexEncodeLower(digest) + ".png";
  base::FilePath home = base::GetHomeDir();
  for (const char* size : {"large", "normal"}) {
    std::string png;
    if (base::ReadFileToStringWithMaxSize(home.Append(".cache/thumbnails").Append(size).Append(name), &png, 1 << 20)) {
      return "data:image/png;base64," + base::Base64Encode(base::as_byte_span(png));
    }
  }
  return std::string();
}

// Chrome's sandboxed decoder for a downloaded picture; deletes itself.
class PictureThumbnail : public ImageDecoder::ImageRequest {
 public:
  explicit PictureThumbnail(base::OnceCallback<void(const std::string&)> done) : done_(std::move(done)) {}
  void OnImageDecoded(const SkBitmap& image) override {
    std::move(done_).Run(DataURL(Fitted(image)));
    delete this;
  }
  void OnDecodeImageFailed() override {
    std::move(done_).Run(std::string());
    delete this;
  }

 private:
  base::OnceCallback<void(const std::string&)> done_;
};
#endif

void Thumbnail(const base::FilePath& path,
               base::CancelableTaskTracker* tracker,
               base::OnceCallback<void(const std::string&)> done) {
  // Nothing found: the file's icon.
  auto or_icon = base::BindOnce(
      [](base::FilePath path, base::CancelableTaskTracker* tracker, base::OnceCallback<void(const std::string&)> done,
         const std::string& url) {
        if (url.empty()) {
          IconThumbnail(path, tracker, std::move(done));
        } else {
          std::move(done).Run(url);
        }
      },
      path, base::Unretained(tracker), std::move(done));
#if BUILDFLAG(IS_WIN)
  base::ThreadPool::CreateCOMSTATaskRunner({base::MayBlock(), base::TaskPriority::USER_VISIBLE})
      ->PostTaskAndReplyWithResult(FROM_HERE, base::BindOnce(&ShellThumbnail, path), std::move(or_icon));
#else
  const std::string extension = base::ToLowerASCII(path.Extension());
  if (extension == ".png" || extension == ".jpg" || extension == ".jpeg" || extension == ".gif" || extension == ".webp" ||
      extension == ".bmp" || extension == ".avif" || extension == ".ico") {
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(
            [](base::FilePath path) {
              std::string bytes;
              if (!base::ReadFileToStringWithMaxSize(path, &bytes, 25 << 20)) {
                bytes.clear();
              }
              return bytes;
            },
            path),
        base::BindOnce(
            [](base::OnceCallback<void(const std::string&)> done, std::string bytes) {
              if (bytes.empty()) {
                std::move(done).Run(std::string());
                return;
              }
              ImageDecoder::Start(new PictureThumbnail(std::move(done)), std::move(bytes));
            },
            std::move(or_icon)));
    return;
  }
  base::ThreadPool::PostTaskAndReplyWithResult(FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
                                               base::BindOnce(&CachedThumbnail, path), std::move(or_icon));
#endif
}

#if BUILDFLAG(IS_WIN)
namespace datatransfer = ABI::Windows::ApplicationModel::DataTransfer;
namespace storage = ABI::Windows::Storage;
namespace collections = ABI::Windows::Foundation::Collections;

// The one file of a share, as the IIterable the data package takes.
class OneItem : public Microsoft::WRL::RuntimeClass<Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::WinRtClassicComMix | Microsoft::WRL::InhibitRoOriginateError>,
                                                    collections::IIterable<storage::IStorageItem*>> {
 public:
  class Iterator
      : public Microsoft::WRL::RuntimeClass<Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::WinRtClassicComMix | Microsoft::WRL::InhibitRoOriginateError>,
                                            collections::IIterator<storage::IStorageItem*>> {
   public:
    explicit Iterator(Microsoft::WRL::ComPtr<storage::IStorageItem> item) : item_(std::move(item)) {}
    IFACEMETHODIMP get_Current(storage::IStorageItem** current) override {
      return done_ ? E_BOUNDS : item_.CopyTo(current);
    }
    IFACEMETHODIMP get_HasCurrent(boolean* has) override {
      *has = !done_;
      return S_OK;
    }
    IFACEMETHODIMP MoveNext(boolean* has) override {
      done_ = true;
      *has = false;
      return S_OK;
    }

   private:
    Microsoft::WRL::ComPtr<storage::IStorageItem> item_;
    bool done_ = false;
  };

  explicit OneItem(Microsoft::WRL::ComPtr<storage::IStorageItem> item) : item_(std::move(item)) {}
  IFACEMETHODIMP First(collections::IIterator<storage::IStorageItem*>** first) override {
    return Microsoft::WRL::Make<Iterator>(item_).CopyTo(first);
  }

 private:
  Microsoft::WRL::ComPtr<storage::IStorageItem> item_;
};

// Windows' share sheet for a downloaded file (macOS Share ▸ AirDrop, Mail…).
void ShareFile(const base::FilePath& path, gfx::NativeWindow window) {
  aura::WindowTreeHost* host = window ? window->GetHost() : nullptr;
  if (!host) {
    return;
  }
  const HWND hwnd = host->GetAcceleratedWidget();
  Microsoft::WRL::ComPtr<storage::IStorageFileStatics> files;
  base::win::ScopedHString class_name = base::win::ScopedHString::Create(RuntimeClass_Windows_Storage_StorageFile);
  if (FAILED(base::win::RoGetActivationFactory(class_name.get(), IID_PPV_ARGS(&files)))) {
    return;
  }
  base::win::ScopedHString path_h = base::win::ScopedHString::Create(path.value());
  Microsoft::WRL::ComPtr<ABI::Windows::Foundation::IAsyncOperation<storage::StorageFile*>> opening;
  if (FAILED(files->GetFileFromPathAsync(path_h.get(), &opening))) {
    return;
  }
  // The operation is kept until it has answered.
  base::win::PostAsyncHandlers(
      opening.Get(),
      base::BindOnce(
          [](Microsoft::WRL::ComPtr<ABI::Windows::Foundation::IAsyncOperation<storage::StorageFile*>>, HWND hwnd,
             std::wstring name, Microsoft::WRL::ComPtr<storage::IStorageFile> file) {
            Microsoft::WRL::ComPtr<storage::IStorageItem> item;
            if (!file || FAILED(file.As(&item))) {
              return;
            }
            // One share at a time; the next replaces it.
            static base::NoDestructor<std::unique_ptr<webshare::ShowShareUIForWindowOperation>> showing;
            *showing = std::make_unique<webshare::ShowShareUIForWindowOperation>(hwnd);
            (*showing)->Run(base::BindOnce(
                [](Microsoft::WRL::ComPtr<storage::IStorageItem> item, std::wstring name,
                   datatransfer::IDataRequestedEventArgs* args) {
                  Microsoft::WRL::ComPtr<datatransfer::IDataRequest> request;
                  Microsoft::WRL::ComPtr<datatransfer::IDataPackage> data;
                  Microsoft::WRL::ComPtr<datatransfer::IDataPackagePropertySet> properties;
                  if (!args || FAILED(args->get_Request(&request)) || FAILED(request->get_Data(&data)) ||
                      FAILED(data->get_Properties(&properties))) {
                    return;
                  }
                  base::win::ScopedHString title = base::win::ScopedHString::Create(name);
                  properties->put_Title(title.get());
                  data->SetStorageItems(Microsoft::WRL::Make<OneItem>(item).Get(), /*readOnly=*/true);
                },
                std::move(item), std::move(name)));
          },
          opening, hwnd, path.BaseName().value()));
}
#endif

#if BUILDFLAG(IS_LINUX)
// "Open With…": the desktop's own application chooser, through the OpenURI portal's `ask`.
void OpenWithPortal(base::ScopedFD fd) {
  if (!fd.is_valid()) {
    return;
  }
  scoped_refptr<dbus::Bus> bus = dbus_thread_linux::GetSharedSessionBus();
  dbus::ObjectProxy* portal = bus->GetObjectProxy("org.freedesktop.portal.Desktop",
                                                  dbus::ObjectPath("/org/freedesktop/portal/desktop"));
  dbus_xdg::Dictionary options;
  options["ask"] = dbus_utils::Variant::Wrap<"b">(true);
  // The request lives until the chooser answers.
  static base::NoDestructor<std::unique_ptr<dbus_xdg::Request>> asking;
  *asking = std::make_unique<dbus_xdg::Request>(bus, portal, "org.freedesktop.portal.OpenURI", "OpenFile",
                                                std::move(options), base::DoNothing(), std::string(), fd);
}
#endif

// "Open With…": the system's own chooser of the apps that open the file.
void OpenWith(const base::FilePath& path, [[maybe_unused]] gfx::NativeWindow window) {
#if BUILDFLAG(IS_WIN)
  // The dialog belongs to the window, so it opens in front of it instead of behind whatever has the foreground.
  aura::WindowTreeHost* host = window ? window->GetHost() : nullptr;
  const HWND parent = host ? host->GetAcceleratedWidget() : nullptr;
  base::ThreadPool::CreateCOMSTATaskRunner({base::MayBlock(), base::TaskPriority::USER_BLOCKING})
      ->PostTask(FROM_HERE, base::BindOnce(
                                [](base::FilePath path, HWND parent) {
                                  OPENASINFO info = {};
                                  info.pcszFile = path.value().c_str();
                                  info.oaifInFlags = OAIF_ALLOW_REGISTRATION | OAIF_EXEC;
                                  ::SHOpenWithDialog(parent, &info);
                                },
                                path, parent));
#else
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_BLOCKING},
      base::BindOnce(
          [](base::FilePath path) {
            return base::ScopedFD(HANDLE_EINTR(::open(path.value().c_str(), O_RDONLY | O_CLOEXEC)));
          },
          path),
      base::BindOnce(&OpenWithPortal));
#endif
}

void MoveToTrash(const base::FilePath& path) {
#if BUILDFLAG(IS_WIN)
  // SHFileOperation wants the path double-NUL-terminated.
  std::wstring from = path.value();
  from.push_back(L'\0');
  SHFILEOPSTRUCTW op = {};
  op.wFunc = FO_DELETE;
  op.pFrom = from.c_str();
  op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT;
  ::SHFileOperationW(&op);
#else
  // The FreeDesktop trash (what Files, KDE and the others share): the file under Trash/files, with a .trashinfo beside it
  // in Trash/info saying where it came from and when, so "Put Back" finds the way.
  std::unique_ptr<base::Environment> env = base::Environment::Create();
  const base::FilePath trash = base::nix::GetXDGDirectory(env.get(), "XDG_DATA_HOME", ".local/share").Append("Trash");
  const base::FilePath files = trash.Append("files");
  const base::FilePath info = trash.Append("info");
  if (!base::CreateDirectory(files) || !base::CreateDirectory(info)) {
    return;
  }
  base::SetPosixFilePermissions(trash, 0700);
  const base::Time::Exploded now = [] {
    base::Time::Exploded exploded;
    base::Time::Now().LocalExplode(&exploded);
    return exploded;
  }();
  const std::string record = base::StringPrintf(
      "[Trash Info]\nPath=%s\nDeletionDate=%04d-%02d-%02dT%02d:%02d:%02d\n",
      base::EscapePath(path.value()).c_str(), now.year, now.month, now.day_of_month, now.hour, now.minute, now.second);
  // A name not in the trash yet: the info file is created first (exclusively), which reserves it.
  for (int attempt = 0; attempt < 1000; ++attempt) {
    const std::string name = attempt == 0 ? path.BaseName().value() : base::StringPrintf("%s.%d", path.BaseName().value().c_str(), attempt);
    const base::FilePath record_path = info.Append(name + ".trashinfo");
    const base::FilePath target = files.Append(name);
    if (base::PathExists(target)) {
      continue;
    }
    base::File reserve(record_path, base::File::FLAG_CREATE | base::File::FLAG_WRITE);
    if (!reserve.IsValid()) {
      continue;
    }
    const bool wrote = reserve.WriteAtCurrentPosAndCheck(base::as_byte_span(record));
    reserve.Close();
    if (!wrote || !base::Move(path, target)) {
      base::DeleteFile(record_path);
    }
    return;
  }
#endif
}

}  // namespace

DownloadWatcher::DownloadWatcher(Profile* profile, Sink sink)
    : profile_(profile),
      manager_(profile->GetDownloadManager()),
      sink_(std::move(sink)) {
  manager_->AddObserver(this);
  std::vector<raw_ptr<download::DownloadItem, VectorExperimental>> items;
  manager_->GetAllDownloads(&items);
  for (auto& item : items) {
    item->AddObserver(this);
  }
}

DownloadWatcher::~DownloadWatcher() {
  if (manager_) {
    manager_->RemoveObserver(this);
    std::vector<raw_ptr<download::DownloadItem, VectorExperimental>> items;
    manager_->GetAllDownloads(&items);
    for (auto& item : items) {
      item->RemoveObserver(this);
    }
  }
}

void DownloadWatcher::OnDownloadCreated(content::DownloadManager*,
                                        download::DownloadItem* item) {
  item->AddObserver(this);
  Report(item);
}

void DownloadWatcher::ManagerGoingDown(content::DownloadManager*) {
  manager_ = nullptr;
}

void DownloadWatcher::OnDownloadUpdated(download::DownloadItem* item) {
  Report(item);
}

void DownloadWatcher::OnDownloadDestroyed(download::DownloadItem* item) {
  item->RemoveObserver(this);
  sink_.Run(base::DictValue()
                .Set("type", "download.removed")
                .Set("id", item->GetGuid()));
}

void DownloadWatcher::Report(download::DownloadItem* item) {
  const base::FilePath path = item->GetTargetFilePath().empty()
                                  ? item->GetFullPath()
                                  : item->GetTargetFilePath();
  sink_.Run(base::DictValue()
                .Set("type", "download.state")
                .Set("id", item->GetGuid())
                .Set("name", path.BaseName().AsUTF8Unsafe())
                .Set("path", path.AsUTF8Unsafe())
                .Set("url", item->GetURL().spec())
                .Set("state", StateOf(item))
                .Set("received", static_cast<double>(item->GetReceivedBytes()))
                .Set("total", static_cast<double>(item->GetTotalBytes()))
                .Set("dangerous", item->IsDangerous() || item->IsInsecure())
                .Set("source", item->GetTabUrl().spec())
                .Set("missing", item->GetState() == download::DownloadItem::COMPLETE &&
                                    item->GetFileExternallyRemoved()));
}

download::DownloadItem* DownloadWatcher::Find(const std::string& guid) {
  return manager_ ? manager_->GetDownloadByGuid(guid) : nullptr;
}

void DownloadWatcher::Act(const std::string& guid,
                          const std::string& action,
                          gfx::NativeWindow window,
                          gfx::NativeView view) {
  // The folder the profile downloads to, from the list's header.
  if (action == "folder") {
    platform_util::OpenItem(profile_, DownloadPrefs::FromBrowserContext(profile_)->DownloadPath(),
                            platform_util::OPEN_FOLDER, base::DoNothing());
    return;
  }
  download::DownloadItem* item = Find(guid);
  if (!item) {
    return;
  }
  if (action == "keep") {
    // Chrome holds a risky file until the person asks for it.
    if (item->IsDangerous()) {
      item->ValidateDangerousDownload();
    }
    if (item->IsInsecure()) {
      item->ValidateInsecureDownload();
    }
  } else if (action == "cancel") {
    item->Cancel(true);
  } else if (action == "pause") {
    item->Pause();
  } else if (action == "resume") {
    item->Resume(true);
  } else if (action == "open" && item->GetState() == download::DownloadItem::COMPLETE) {
    platform_util::OpenItem(profile_, item->GetTargetFilePath(),
                            platform_util::OPEN_FILE, base::DoNothing());
  } else if (action == "thumbnail" && item->GetState() == download::DownloadItem::COMPLETE) {
    Thumbnail(item->GetTargetFilePath(), &icons_,
              base::BindOnce(
                  [](base::WeakPtr<DownloadWatcher> self, std::string guid, const std::string& url) {
                    if (self && !url.empty()) {
                      self->sink_.Run(
                          base::DictValue().Set("type", "download.thumbnail").Set("id", guid).Set("data", url));
                    }
                  },
                  weak_factory_.GetWeakPtr(), guid));
  } else if (action == "drag" && item->GetState() == download::DownloadItem::COMPLETE) {
    // The file itself, dragged out to the desktop, a folder or another program (macOS onDrag).
    DragDownloadItem(item, nullptr, view);
#if BUILDFLAG(IS_WIN)
  } else if (action == "share" && item->GetState() == download::DownloadItem::COMPLETE) {
    ShareFile(item->GetTargetFilePath(), window);
#endif
  } else if (action == "show") {
    platform_util::ShowItemInFolder(profile_, item->GetTargetFilePath());
  } else if (action == "remove") {
    item->Remove();
  } else if (action == "retry") {
    // A failed download picks up where it stopped when the server allows, else starts over.
    if (item->GetState() == download::DownloadItem::INTERRUPTED && item->CanResume()) {
      item->Resume(true);
    } else if (manager_ && item->GetURL().is_valid()) {
      auto params = std::make_unique<download::DownloadUrlParameters>(item->GetURL(), net::DefineNetworkTrafficAnnotation("melon_download_retry", R"(
            semantics { sender: "Melon downloads" description: "Downloads again a file whose download failed, when the person chooses Retry." trigger: "Retry on a failed download." data: "The download's address." destination: WEBSITE }
            policy { cookies_allowed: YES setting: "None." policy_exception_justification: "Asked for by the person." })"));
      params->set_referrer(item->GetReferrerUrl());
      manager_->DownloadUrl(std::move(params));
    }
  } else if (action == "copy" && item->GetState() == download::DownloadItem::COMPLETE) {
    // The file itself, to paste into Explorer or a mail.
    ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste)
        .WriteFilenames(ui::FileInfosToURIList({ui::FileInfo(item->GetTargetFilePath(), base::FilePath())}));
  } else if (action == "openWith" && item->GetState() == download::DownloadItem::COMPLETE) {
    OpenWith(item->GetTargetFilePath(), window);
  } else if (action == "trash" && item->GetState() == download::DownloadItem::COMPLETE) {
    // To the Recycle Bin (the Mac's Trash), then off the list.
    base::ThreadPool::PostTaskAndReply(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&MoveToTrash, item->GetTargetFilePath()),
        base::BindOnce(
            [](base::WeakPtr<DownloadWatcher> self, std::string guid) {
              if (download::DownloadItem* item = self ? self->Find(guid) : nullptr) {
                item->Remove();
              }
            },
            weak_factory_.GetWeakPtr(), guid));
  }
}

}  // namespace melon
