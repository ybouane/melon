// bprobe: does a window get a live backdrop blur, and what turns it off?
//
// One probe window gets one backdrop implementation (--mode), applied at one moment (--when), then a list of operations
// (--ops) that Chromium does to its windows (re-extend the frame, move, resize, maximize, lose and regain activation, recreate
// the swap chain). After each step it measures the screen under the probe against an animated, high-contrast window placed
// behind it:
//   FLAT  - nothing moves behind the probe: opaque tint or DWM's solid fallback
//   RAW   - the animation shows through sharp: plain transparency, no blur
//   BLUR  - the animation shows through smooth and moving: a live blur of what is behind (not a wallpaper simulation, which
//           would not move with the animation)
// Everything is logged with timestamps relative to the process start. Results go to --out as probe.log, one BMP per
// measurement, and a final summary line "RESULT ...". Windows subsystem: no console window over the screenshot.
//
//   bprobe.exe --mode accent|sbt-acrylic|sbt-mica|sbt-micaalt|wincomp|none --content gdi|dcomp --when before|show|frame|activate
//              --ops "m,deactivate,m,activate,m,move,m,resize,m,maximize,m,restore,m" --out C:/dir --name label
//              [--style 0x..] [--ex 0x..] [--tint AARRGGBB] [--blur 30] [--extend -1|0|none] [--caps]

#include <windows.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dwmapi.h>
#include <dxgi1_2.h>
#include <shellapi.h>
#include <wrl/client.h>

#include <algorithm>
#include <cmath>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#include <DispatcherQueue.h>
#include <windows.ui.composition.interop.h>
#include <windows.graphics.effects.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Numerics.h>
#include <winrt/Windows.Graphics.Effects.h>
#include <winrt/Windows.System.h>
#include <winrt/Windows.UI.Composition.h>
#include <winrt/Windows.UI.Composition.Desktop.h>
#include <winrt/Windows.UI.h>

using Microsoft::WRL::ComPtr;
namespace wf = winrt::Windows::Foundation;
namespace wc = winrt::Windows::UI::Composition;

// ---------------------------------------------------------------------------------------------------- options + log
struct Options {
  std::string mode = "accent", content = "gdi", when = "show", ops = "m", out = "C:/Users/ybouane/melon-port/probe/out",
              name = "probe", extend = "auto", build;
  DWORD style = WS_POPUP, ex = 0;
  unsigned tint = 0x30FFFFFF;  // AARRGGBB
  float blur = 30;
  int x = 80, y = 120, w = 520, h = 420;
  bool caps = false, hold = false;
  unsigned long long hwnd = 0;
} g;

static FILE* g_log = nullptr;
static ULONGLONG g_t0 = 0;

static void Log(const char* fmt, ...) {
  char buf[1024];
  va_list a;
  va_start(a, fmt);
  vsnprintf(buf, sizeof buf, fmt, a);
  va_end(a);
  if (g_log) {
    fprintf(g_log, "t=%5llums %s\n", GetTickCount64() - g_t0, buf);
    fflush(g_log);
  }
}

static std::string Narrow(const wchar_t* w) {
  char b[512];
  WideCharToMultiByte(CP_UTF8, 0, w, -1, b, sizeof b, nullptr, nullptr);
  return b;
}

static void Parse() {
  int argc;
  wchar_t** argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  for (int i = 1; i < argc; i++) {
    std::string k = Narrow(argv[i]);
    auto next = [&]() { return i + 1 < argc ? Narrow(argv[++i]) : std::string(); };
    if (k == "--mode") g.mode = next();
    else if (k == "--content") g.content = next();
    else if (k == "--when") g.when = next();
    else if (k == "--ops") g.ops = next();
    else if (k == "--out") g.out = next();
    else if (k == "--name") g.name = next();
    else if (k == "--extend") g.extend = next();
    else if (k == "--build") g.build = next();
    else if (k == "--style") g.style = strtoul(next().c_str(), nullptr, 0);
    else if (k == "--ex") g.ex = strtoul(next().c_str(), nullptr, 0);
    else if (k == "--tint") g.tint = strtoul(next().c_str(), nullptr, 16);
    else if (k == "--blur") g.blur = (float)atof(next().c_str());
    else if (k == "--hwnd") g.hwnd = strtoull(next().c_str(), nullptr, 10);
    else if (k == "--caps") g.caps = true;
    else if (k == "--hold") g.hold = true;
  }
  LocalFree(argv);
}

// ---------------------------------------------------------------------------------------------------- animated window
static HWND g_anim = nullptr, g_probe = nullptr;
static int g_phase = 0;

static LRESULT CALLBACK AnimProc(HWND h, UINT m, WPARAM w, LPARAM l) {
  if (m == WM_TIMER) {
    g_phase += 7;
    HDC dc = GetDC(h);
    RECT r;
    GetClientRect(h, &r);
    HDC mem = CreateCompatibleDC(dc);
    HBITMAP bmp = CreateCompatibleBitmap(dc, r.right, r.bottom);
    SelectObject(mem, bmp);
    const COLORREF cols[3] = {RGB(255, 0, 0), RGB(255, 255, 255), RGB(0, 80, 255)};
    HBRUSH brushes[3];
    for (int i = 0; i < 3; i++) brushes[i] = CreateSolidBrush(cols[i]);
    for (int x = -72; x < r.right + 72; x += 24) {
      RECT s = {x + g_phase % 72, 0, x + g_phase % 72 + 24, r.bottom};
      int idx = (((x + 72) / 24) % 3 + 3) % 3;
      FillRect(mem, &s, brushes[idx]);
    }
    BitBlt(dc, 0, 0, r.right, r.bottom, mem, 0, 0, SRCCOPY);
    for (HBRUSH b : brushes) DeleteObject(b);
    DeleteDC(mem);
    DeleteObject(bmp);
    ReleaseDC(h, dc);
    return 0;
  }
  return DefWindowProcW(h, m, w, l);
}

// ---------------------------------------------------------------------------------------------------- DComp content
static ComPtr<ID3D11Device> g_d3d;
static ComPtr<IDXGISwapChain1> g_swap;
static ComPtr<IDCompositionDevice> g_dcomp;
static ComPtr<IDCompositionTarget> g_target;
static ComPtr<IDCompositionVisual> g_visual;
static int g_frames = 0;

static void PresentDcomp(bool recreate) {
  RECT r;
  GetClientRect(g_probe, &r);
  if (!g_d3d) {
    D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &g_d3d, nullptr, nullptr);
    if (!g_d3d) {
      Log("D3D11 hardware device failed; trying WARP");
      D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_WARP, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &g_d3d, nullptr, nullptr);
    }
    ComPtr<IDXGIDevice> dxgi;
    g_d3d.As(&dxgi);
    DCompositionCreateDevice(dxgi.Get(), IID_PPV_ARGS(&g_dcomp));
    g_dcomp->CreateTargetForHwnd(g_probe, TRUE, &g_target);
    g_dcomp->CreateVisual(&g_visual);
    g_target->SetRoot(g_visual.Get());
  }
  if (recreate || !g_swap) {
    g_swap.Reset();
    ComPtr<IDXGIDevice> dxgi;
    g_d3d.As(&dxgi);
    ComPtr<IDXGIAdapter> ad;
    dxgi->GetAdapter(&ad);
    ComPtr<IDXGIFactory2> fac;
    ad->GetParent(IID_PPV_ARGS(&fac));
    DXGI_SWAP_CHAIN_DESC1 d = {};
    d.Width = r.right;
    d.Height = r.bottom;
    d.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    d.SampleDesc.Count = 1;
    d.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    d.BufferCount = 2;
    d.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
    d.AlphaMode = DXGI_ALPHA_MODE_PREMULTIPLIED;
    fac->CreateSwapChainForComposition(g_d3d.Get(), &d, nullptr, &g_swap);
    g_visual->SetContent(g_swap.Get());
    g_dcomp->Commit();
    Log("swap chain %s %dx%d premultiplied", recreate ? "recreated" : "created", r.right, r.bottom);
  } else {
    DXGI_SWAP_CHAIN_DESC1 d;
    g_swap->GetDesc1(&d);
    if ((int)d.Width != r.right || (int)d.Height != r.bottom) g_swap->ResizeBuffers(0, r.right, r.bottom, DXGI_FORMAT_UNKNOWN, 0);
  }
  ComPtr<ID3D11Texture2D> tex;
  g_swap->GetBuffer(0, IID_PPV_ARGS(&tex));
  ComPtr<ID3D11RenderTargetView> rtv;
  g_d3d->CreateRenderTargetView(tex.Get(), nullptr, &rtv);
  ComPtr<ID3D11DeviceContext> ctx;
  g_d3d->GetImmediateContext(&ctx);
  // Fully transparent premultiplied pixels: whatever blur there is must come from the backdrop route, not from this surface.
  const float clear[4] = {0, 0, 0, 0};
  ctx->ClearRenderTargetView(rtv.Get(), clear);
  g_swap->Present(1, 0);
  if (++g_frames == 1) Log("first dcomp frame presented");
}

// ---------------------------------------------------------------------------------------------------- WinRT compositor
static wc::Compositor g_comp{nullptr};
static wc::Desktop::DesktopWindowTarget g_wtarget{nullptr};
static winrt::Windows::System::DispatcherQueueController g_dq{nullptr};

// A Gaussian blur effect description, handed to the compositor through the Direct2D interop interface (no Win2D needed).
struct BlurEffect : winrt::implements<BlurEffect, winrt::Windows::Graphics::Effects::IGraphicsEffect,
                                      winrt::Windows::Graphics::Effects::IGraphicsEffectSource, ABI::Windows::Graphics::Effects::IGraphicsEffectD2D1Interop> {
  float radius;
  winrt::hstring name_;
  wc::CompositionEffectSourceParameter source{L"backdrop"};
  explicit BlurEffect(float r) : radius(r) {}
  winrt::hstring Name() { return name_; }
  void Name(winrt::hstring const& v) { name_ = v; }
  IFACEMETHODIMP GetEffectId(GUID* id) override {
    *id = {0x1FEB6D69, 0x2FE6, 0x4AC9, {0x8C, 0x58, 0x1D, 0x7F, 0x93, 0xE7, 0xA6, 0xA5}};  // CLSID_D2D1GaussianBlur
    return S_OK;
  }
  IFACEMETHODIMP GetNamedPropertyMapping(LPCWSTR, UINT*, ABI::Windows::Graphics::Effects::GRAPHICS_EFFECT_PROPERTY_MAPPING*) override { return E_INVALIDARG; }
  IFACEMETHODIMP GetPropertyCount(UINT* c) override { *c = 3; return S_OK; }
  IFACEMETHODIMP GetProperty(UINT i, ABI::Windows::Foundation::IPropertyValue** v) override {
    wf::IInspectable p = i == 0 ? wf::PropertyValue::CreateSingle(radius) : i == 1 ? wf::PropertyValue::CreateUInt32(1) : wf::PropertyValue::CreateUInt32(0);
    *v = reinterpret_cast<ABI::Windows::Foundation::IPropertyValue*>(winrt::detach_abi(p.as<wf::IPropertyValue>()));
    return S_OK;
  }
  IFACEMETHODIMP GetSource(UINT i, ABI::Windows::Graphics::Effects::IGraphicsEffectSource** s) override {
    if (i != 0) return E_INVALIDARG;
    *s = reinterpret_cast<ABI::Windows::Graphics::Effects::IGraphicsEffectSource*>(winrt::detach_abi(source.as<winrt::Windows::Graphics::Effects::IGraphicsEffectSource>()));
    return S_OK;
  }
  IFACEMETHODIMP GetSourceCount(UINT* c) override { *c = 1; return S_OK; }
};

static void ApplyWinComp() {
  { BOOL on = TRUE; HRESULT hr = DwmSetWindowAttribute(g_probe, 17 /*DWMWA_USE_HOSTBACKDROPBRUSH*/, &on, sizeof on); Log("DWMWA_USE_HOSTBACKDROPBRUSH hr=0x%08lx", hr); }
  g_comp = wc::Compositor();
  auto interop = g_comp.as<ABI::Windows::UI::Composition::Desktop::ICompositorDesktopInterop>();
  winrt::check_hresult(interop->CreateDesktopWindowTarget(
      g_probe, FALSE, reinterpret_cast<ABI::Windows::UI::Composition::Desktop::IDesktopWindowTarget**>(winrt::put_abi(g_wtarget))));
  auto root = g_comp.CreateContainerVisual();
  root.RelativeSizeAdjustment({1, 1});
  g_wtarget.Root(root);
  auto host = g_comp.CreateHostBackdropBrush();
  auto effect = winrt::make<BlurEffect>(g.blur);
  auto factory = g_comp.CreateEffectFactory(effect.as<winrt::Windows::Graphics::Effects::IGraphicsEffect>());
  auto brush = factory.CreateBrush();
  brush.SetSourceParameter(L"backdrop", host);
  auto sprite = g_comp.CreateSpriteVisual();
  sprite.RelativeSizeAdjustment({1, 1});
  sprite.Brush(brush);
  root.Children().InsertAtTop(sprite);
  auto tint = g_comp.CreateSpriteVisual();
  tint.RelativeSizeAdjustment({1, 1});
  tint.Brush(g_comp.CreateColorBrush(winrt::Windows::UI::ColorHelper::FromArgb(g.tint >> 24, (g.tint >> 16) & 255, (g.tint >> 8) & 255, g.tint & 255)));
  root.Children().InsertAtTop(tint);
  Log("wincomp: host backdrop brush + gaussian blur(%.0f) + tint applied", g.blur);
}

// ---------------------------------------------------------------------------------------------------- backdrop routes
struct AccentPolicy { int state, flags, color, anim; };
struct CompData { int attr; void* data; ULONG size; };

static void SetAccent(int state, unsigned argb) {
  using Fn = BOOL(WINAPI*)(HWND, CompData*);
  static auto fn = (Fn)GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetWindowCompositionAttribute");
  // AccentPolicy colour is AABBGGRR.
  unsigned abgr = (argb & 0xFF000000) | ((argb & 0xFF) << 16) | (argb & 0xFF00) | ((argb >> 16) & 0xFF);
  AccentPolicy p = {state, 0, (int)abgr, 0};
  CompData d = {19, &p, sizeof p};
  BOOL ok = fn ? fn(g_probe, &d) : FALSE;
  Log("accent state=%d color=%08x ok=%d", state, argb, ok);
}

static void Extend(int v) {
  MARGINS m = {v, v, v, v};
  HRESULT hr = DwmExtendFrameIntoClientArea(g_probe, &m);
  Log("DwmExtendFrameIntoClientArea(%d) hr=0x%08lx", v, hr);
}

static void SetSbt(int type) {
  HRESULT hr = DwmSetWindowAttribute(g_probe, 38 /*DWMWA_SYSTEMBACKDROP_TYPE*/, &type, sizeof type);
  Log("DWMWA_SYSTEMBACKDROP_TYPE=%d hr=0x%08lx", type, hr);
}

static void ApplyBackdrop() {
  Log("apply backdrop mode=%s", g.mode.c_str());
  const bool ext = g.extend == "auto" ? g.mode.rfind("sbt", 0) == 0 : g.extend != "none";
  if (g.mode == "accent") SetAccent(4, g.tint);
  else if (g.mode == "accent-hostbackdrop") SetAccent(5, g.tint);
  else if (g.mode == "sbt-acrylic") SetSbt(3);
  else if (g.mode == "sbt-mica") SetSbt(2);
  else if (g.mode == "sbt-micaalt") SetSbt(4);
  else if (g.mode == "wincomp") ApplyWinComp();
  if (g.extend == "1top") { MARGINS m = {0, 0, 1, 0}; HRESULT hr = DwmExtendFrameIntoClientArea(g_probe, &m); Log("Extend {0,0,1,0} hr=0x%08lx", hr); }
  else if (ext && g.extend != "none") Extend(g.extend == "auto" || g.extend == "-1" ? -1 : atoi(g.extend.c_str()));
}

// ---------------------------------------------------------------------------------------------------- measuring
struct Shot { std::vector<BYTE> px; int w = 0, h = 0; };

static RECT Interior() {
  RECT r;
  GetWindowRect(g_probe, &r);
  if (g.hwnd) {  // an existing window (Melon): its sidebar column, which is translucent over the backdrop
    return RECT{r.left + 12, r.top + 100, r.left + 150, r.top + 360};
  }
  InflateRect(&r, -40, -40);
  if (IsZoomed(g_probe)) {  // maximized: stay clear of the taskbar and the edges
    r = {200, 200, 600, 500};
  }
  return r;
}

static Shot Grab(RECT r) {
  Shot s;
  s.w = r.right - r.left;
  s.h = r.bottom - r.top;
  s.px.resize((size_t)s.w * s.h * 4);
  HDC sc = GetDC(nullptr), mem = CreateCompatibleDC(sc);
  BITMAPINFO bi = {};
  bi.bmiHeader = {sizeof(BITMAPINFOHEADER), s.w, -s.h, 1, 32, BI_RGB};
  void* bits;
  HBITMAP bmp = CreateDIBSection(sc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
  SelectObject(mem, bmp);
  BitBlt(mem, 0, 0, s.w, s.h, sc, r.left, r.top, SRCCOPY | CAPTUREBLT);
  memcpy(s.px.data(), bits, s.px.size());
  DeleteObject(bmp);
  DeleteDC(mem);
  ReleaseDC(nullptr, sc);
  return s;
}

static void Stamp(Shot& s, const std::string& text) {
  HDC sc = GetDC(nullptr), mem = CreateCompatibleDC(sc);
  BITMAPINFO bi = {};
  bi.bmiHeader = {sizeof(BITMAPINFOHEADER), s.w, -s.h, 1, 32, BI_RGB};
  void* bits;
  HBITMAP bmp = CreateDIBSection(sc, &bi, DIB_RGB_COLORS, &bits, nullptr, 0);
  SelectObject(mem, bmp);
  memcpy(bits, s.px.data(), s.px.size());
  HFONT f = CreateFontW(18, 0, 0, 0, FW_BOLD, 0, 0, 0, DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, L"Consolas");
  SelectObject(mem, f);
  RECT box = {0, 0, s.w, 22};
  FillRect(mem, &box, (HBRUSH)GetStockObject(BLACK_BRUSH));
  SetTextColor(mem, RGB(255, 255, 255));
  SetBkMode(mem, TRANSPARENT);
  TextOutA(mem, 4, 2, text.c_str(), (int)text.size());
  memcpy(s.px.data(), bits, s.px.size());
  DeleteObject(f);
  DeleteObject(bmp);
  DeleteDC(mem);
  ReleaseDC(nullptr, sc);
}

static void SaveBmp(const char* path, const Shot& s) {
  BITMAPFILEHEADER f = {0x4D42, (DWORD)(54 + s.px.size()), 0, 0, 54};
  BITMAPINFOHEADER i = {sizeof i, s.w, -s.h, 1, 32, BI_RGB, (DWORD)s.px.size()};
  FILE* fp = fopen(path, "wb");
  if (!fp) return;
  fwrite(&f, sizeof f, 1, fp);
  fwrite(&i, sizeof i, 1, fp);
  fwrite(s.px.data(), 1, s.px.size(), fp);
  fclose(fp);
}

static void FitAnim() {
  RECT r;
  GetWindowRect(g_probe, &r);
  SetWindowPos(g_anim, g_probe, r.left - 60, r.top - 60, r.right - r.left + 120, r.bottom - r.top + 120, SWP_NOACTIVATE);
}

static void Pump(int ms) {
  ULONGLONG end = GetTickCount64() + ms;
  while (GetTickCount64() < end) {
    MSG m;
    while (PeekMessageW(&m, nullptr, 0, 0, PM_REMOVE)) {
      TranslateMessage(&m);
      DispatchMessageW(&m);
    }
    if (g.content == "dcomp" && g_swap) PresentDcomp(false);
    Sleep(8);
  }
}

static int g_step = 0;
static std::string g_summary;

static void Measure(const std::string& label) {
  Pump(300);
  RECT r = Interior();
  std::vector<Shot> shots;
  for (int i = 0; i < 6; i++) {
    shots.push_back(Grab(r));
    Pump(90);
  }
  const int n = (int)shots.size();
  double motion = 0, sharp = 0, mean = 0;
  const int W = shots[0].w, H = shots[0].h;
  for (int i = 1; i < n; i++)
    for (size_t p = 0; p < shots[i].px.size(); p += 4 * 7)  // sampled
      for (int c = 0; c < 3; c++) motion += abs((int)shots[i].px[p + c] - (int)shots[i - 1].px[p + c]);
  size_t cnt = 0;
  for (int y = 0; y < H; y += 5)
    for (int x = 0; x < W - 1; x++) {
      size_t p = ((size_t)y * W + x) * 4;
      for (int c = 0; c < 3; c++) sharp += abs((int)shots[n - 1].px[p + c] - (int)shots[n - 1].px[p + 4 + c]), mean += shots[n - 1].px[p + c];
      cnt += 3;
    }
  size_t mcnt = 0;
  for (int i = 1; i < n; i++) mcnt += (shots[i].px.size() / 28) * 3;
  motion /= (double)mcnt;
  sharp /= (double)cnt;
  mean /= (double)cnt;
  const char* cls = motion < 0.25 ? "FLAT" : (g.hwnd ? motion > 8.0 : sharp > 3.0) ? "RAW" : "BLUR";
  char line[256];
  snprintf(line, sizeof line, "%-28s motion=%6.2f sharp=%6.2f mean=%5.1f -> %s", label.c_str(), motion, sharp, mean, cls);
  Log("MEASURE %s", line);
  g_summary += std::string(cls) + "(" + label + ") ";
  char path[600];
  snprintf(path, sizeof path, "%s/%s-%02d-%s.bmp", g.out.c_str(), g.name.c_str(), ++g_step, label.c_str());
  RECT big;
  GetWindowRect(g_probe, &big);
  InflateRect(&big, 40, 40);
  Shot full = Grab(big);
  Stamp(full, "build " + g.build + " | " + g.name + " | " + label + " -> " + cls);
  SaveBmp(path, full);
}

// ---------------------------------------------------------------------------------------------------- the probe window
static LRESULT CALLBACK ProbeProc(HWND h, UINT m, WPARAM w, LPARAM l) {
  switch (m) {
    case WM_ERASEBKGND:
      if (g.content == "gdi") {
        RECT r;
        GetClientRect(h, &r);
        FillRect((HDC)w, &r, (HBRUSH)GetStockObject(BLACK_BRUSH));
      }
      return 1;
    case WM_ACTIVATE: Log("WM_ACTIVATE %s", LOWORD(w) ? "active" : "inactive"); break;
    case WM_NCACTIVATE: Log("WM_NCACTIVATE %lld", (long long)w); break;
    case WM_NCCALCSIZE: if (w) return 0; break;  // no frame: client = window
    case WM_NCHITTEST: return HTCLIENT;
    case WM_SIZE: if (g.content == "dcomp" && g_swap) PresentDcomp(false); break;
    case WM_DESTROY: PostQuitMessage(0); return 0;
  }
  return DefWindowProcW(h, m, w, l);
}

static void Foreground(HWND h) {
  HWND fg = GetForegroundWindow();
  DWORD t1 = GetWindowThreadProcessId(fg, nullptr), t2 = GetCurrentThreadId();
  if (t1 != t2) AttachThreadInput(t2, t1, TRUE);
  keybd_event(VK_MENU, 0, 0, 0);
  keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0);
  SetForegroundWindow(h);
  if (t1 != t2) AttachThreadInput(t2, t1, FALSE);
}

static void RunOps() {
  std::string rest = g.ops + ",";
  size_t pos;
  while ((pos = rest.find(',')) != std::string::npos) {
    std::string op = rest.substr(0, pos);
    rest.erase(0, pos + 1);
    if (op.empty()) continue;
    RECT r;
    GetWindowRect(g_probe, &r);
    Log("op %s", op.c_str());
    if (op == "m") Measure("measure");
    else if (op.rfind("m:", 0) == 0) Measure(op.substr(2));
    else if (op == "deactivate") { Foreground(FindWindowW(L"Shell_TrayWnd", nullptr)); Pump(500); }
    else if (op == "activate") { Foreground(g_probe); Pump(500); }
    else if (op == "move") { SetWindowPos(g_probe, nullptr, r.left + 60, r.top + 40, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE); SetWindowPos(g_anim, nullptr, r.left + 60 - 60, r.top + 40 - 60, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE); Pump(300); }
    else if (op == "resize") { SetWindowPos(g_probe, nullptr, 0, 0, r.right - r.left + 80, r.bottom - r.top + 60, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE); SetWindowPos(g_anim, nullptr, 0, 0, r.right - r.left + 80 + 120, r.bottom - r.top + 60 + 120, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE); Pump(300); }
    else if (op == "maximize") { ShowWindow(g_probe, SW_MAXIMIZE); Pump(300); FitAnim(); Pump(300); }
    else if (op == "restore") { ShowWindow(g_probe, SW_RESTORE); Pump(300); FitAnim(); Pump(300); }
    else if (op == "extendall") Extend(-1);
    else if (op == "extend0") Extend(0);
    else if (op == "extend1top") { MARGINS m = {0, 0, 1, 0}; DwmExtendFrameIntoClientArea(g_probe, &m); Log("extend {0,0,1,0}"); }
    else if (op == "reapply") ApplyBackdrop();
    else if (op == "recreate-swapchain") { if (g.content == "dcomp") PresentDcomp(true); Pump(300); }
    else if (op.rfind("sleep", 0) == 0) Pump(atoi(op.c_str() + 5));
    else if (op == "hide") { ShowWindow(g_probe, SW_HIDE); Pump(300); }
    else if (op == "show") { ShowWindow(g_probe, SW_SHOWNA); Pump(500); }
  }
}

static void Caps() {
  winrt::init_apartment(winrt::apartment_type::single_threaded);
  DispatcherQueueOptions o = {sizeof o, DQTYPE_THREAD_CURRENT, DQTAT_COM_STA};
  ABI::Windows::System::IDispatcherQueueController* c = nullptr;
  HRESULT hr = CreateDispatcherQueueController(o, &c);
  Log("CreateDispatcherQueueController hr=0x%08lx", hr);
  try {
    auto caps = wc::CompositionCapabilities::GetForCurrentView();
    Log("CAPS AreEffectsSupported=%d AreEffectsFast=%d", (int)caps.AreEffectsSupported(), (int)caps.AreEffectsFast());
    caps.Changed([](auto&& s, auto&&) { Log("CAPS changed: supported=%d fast=%d", (int)s.AreEffectsSupported(), (int)s.AreEffectsFast()); });
    Pump(1500);
  } catch (winrt::hresult_error const& e) {
    Log("CAPS failed 0x%08x %s", (unsigned)e.code().value, winrt::to_string(e.message()).c_str());
  }
}

int WINAPI wWinMain(HINSTANCE inst, HINSTANCE, PWSTR, int) {
  g_t0 = GetTickCount64();
  Parse();
  CreateDirectoryA(g.out.c_str(), nullptr);
  char lp[600];
  snprintf(lp, sizeof lp, "%s/%s.log", g.out.c_str(), g.name.c_str());
  g_log = fopen(lp, "w");
  Log("bprobe build=%s mode=%s content=%s when=%s ops=%s tint=%08x style=0x%lx ex=0x%lx", g.build.c_str(), g.mode.c_str(), g.content.c_str(), g.when.c_str(), g.ops.c_str(), g.tint, g.style, g.ex);
  SetProcessDPIAware();
  if (g.caps || g.mode == "wincomp") Caps();

  WNDCLASSW ac = {0, AnimProc, 0, 0, inst, nullptr, LoadCursor(nullptr, IDC_ARROW), nullptr, nullptr, L"BAnim"};
  RegisterClassW(&ac);
  WNDCLASSW pc = {0, ProbeProc, 0, 0, inst, nullptr, LoadCursor(nullptr, IDC_ARROW), nullptr, nullptr, L"BProbe"};
  RegisterClassW(&pc);
  if (g.hwnd) {
    g_probe = (HWND)(UINT_PTR)g.hwnd;
    RECT r;
    GetWindowRect(g_probe, &r);
    g_anim = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, L"BAnim", L"anim", WS_POPUP, r.left - 60, r.top - 60, r.right - r.left + 120, r.bottom - r.top + 120, nullptr, nullptr, inst, nullptr);
    SetTimer(g_anim, 1, 16, nullptr);
    ShowWindow(g_anim, SW_SHOWNOACTIVATE);
    SetWindowPos(g_anim, g_probe, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);  // just behind the target
    Log("observing hwnd=%llu", g.hwnd);
    Pump(800);
    RunOps();
    Log("RESULT %s | %s", g.name.c_str(), g_summary.c_str());
    DestroyWindow(g_anim);
    if (g_log) fclose(g_log);
    return 0;
  }
  g_anim = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, L"BAnim", L"anim", WS_POPUP | WS_VISIBLE, g.x - 60, g.y - 60, g.w + 120, g.h + 120, nullptr, nullptr, inst, nullptr);
  SetTimer(g_anim, 1, 16, nullptr);
  Pump(400);

  DWORD ex = g.ex | (g.content == "dcomp" ? WS_EX_NOREDIRECTIONBITMAP : 0);
  g_probe = CreateWindowExW(ex, L"BProbe", L"probe", g.style, g.x, g.y, g.w, g.h, nullptr, nullptr, inst, nullptr);
  Log("probe created style=0x%lx ex=0x%lx", GetWindowLongW(g_probe, GWL_STYLE), GetWindowLongW(g_probe, GWL_EXSTYLE));
  if (g.when == "before") ApplyBackdrop();
  if (g.content == "dcomp") PresentDcomp(false);
  ShowWindow(g_probe, SW_SHOW);
  Log("shown");
  if (g.when == "show") ApplyBackdrop();
  Pump(250);
  UpdateWindow(g_probe);
  Log("first frame done");
  if (g.when == "frame") ApplyBackdrop();
  Foreground(g_probe);
  Pump(300);
  if (g.when == "activate") ApplyBackdrop();
  Pump(800);
  RunOps();
  Log("RESULT %s | %s", g.name.c_str(), g_summary.c_str());
  if (g.hold) Pump(8000);
  if (g_log) fclose(g_log);
  return 0;
}
