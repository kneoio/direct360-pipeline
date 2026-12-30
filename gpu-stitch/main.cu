// GoPro MAX `.360` to equirectangular HEVC, all on an NVIDIA GPU: NVDEC decodes both lenses,
// a CUDA kernel blends and projects them, // NVENC encodes. Frames stay in GPU memory. Builds on Linux and Windows.
//
//   gpu-stitch input.360 output.mp4 [seconds] [cq] [proxy.mp4]
//   gpu-stitch --version     exit 0 only when this computer's card can run it
#include <cuda_runtime.h>
#include <deque>
#ifdef _WIN32
#include <process.h>
#else
#include <sys/resource.h>
#include <unistd.h>
#endif
#include <chrono>
#include <climits>
#include <cstring>
#include "lut.h"

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/hwcontext.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>
}

// hwcontext_cuda.h clashes with cuda.h. This flag makes the device use the CUDA context already current here.
static const int USE_CURRENT_CONTEXT = 1 << 1;

#define CHECK(call)                                                       \
  do {                                                                    \
    int err_ = (call);                                                    \
    if (err_ < 0) {                                                       \
      char msg_[128];                                                     \
      av_strerror(err_, msg_, sizeof msg_);                               \
      throw std::runtime_error(std::string(#call ": ") + msg_);           \
    }                                                                     \
  } while (0)
#define CUDA(call)                                                        \
  do {                                                                    \
    cudaError_t err_ = (call);                                            \
    if (err_ != cudaSuccess) throw std::runtime_error(std::string(#call ": ") + cudaGetErrorString(err_)); \
  } while (0)

struct Plane {
  const uint8_t *p[2];  // one per lens
  int pitch[2];
  int w, h;
  float maxv;
  bool wide;  // 16 bits per sample, value in the high bits
};

template <typename T>
__host__ __device__ inline T clampTo(T v, T lo, T hi) { return v < lo ? lo : v > hi ? hi : v; }

// `step` 1 reads luma, 2 reads one component of interleaved chroma.
__device__ inline float readAt(const Plane &pl, int lens, int x, int y, int step, int comp) {
  x = clampTo(x, 0, pl.w - 1);
  y = clampTo(y, 0, pl.h - 1);
  const uint8_t *row = pl.p[lens] + (size_t)y * pl.pitch[lens];
  int i = x * step + comp;
  return pl.wide ? (float)(((const uint16_t *)row)[i] >> 6) : (float)row[i];
}

__device__ inline float cubic(float a, float b, float c, float d, float t) {
  return b + 0.5f * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

__device__ inline float bicubicAt(const Plane &pl, int lens, float x, float y) {
  int i = (int)floorf(x), j = (int)floorf(y);
  float u = x - i, v = y - j, r[4];
  for (int k = 0; k < 4; k++) {
    int yy = j + k - 1;
    r[k] = cubic(readAt(pl, lens, i - 1, yy, 1, 0), readAt(pl, lens, i, yy, 1, 0),
                 readAt(pl, lens, i + 1, yy, 1, 0), readAt(pl, lens, i + 2, yy, 1, 0), u);
  }
  return cubic(r[0], r[1], r[2], r[3], v);
}

__device__ inline float bilinearAt(const Plane &pl, int lens, float x, float y, int comp) {
  int i = (int)floorf(x), j = (int)floorf(y);
  float u = x - i, v = y - j;
  float top = readAt(pl, lens, i, j, 2, comp) * (1 - u) + readAt(pl, lens, i + 1, j, 2, comp) * u;
  float bot = readAt(pl, lens, i, j + 1, 2, comp) * (1 - u) + readAt(pl, lens, i + 1, j + 1, 2, comp) * u;
  return top * (1 - v) + bot * v;
}

// A CUDA block holds at most 1024 threads.
static const int BLOCK = 32;

__global__ void lumaKernel(const Entry *lut, Plane pl, uint8_t *out, int outPitch, int ow, float gain, float lift) {
  int x = blockIdx.x * BLOCK + threadIdx.x, y = blockIdx.y * BLOCK + threadIdx.y;
  if (x >= ow || y >= gridDim.y * BLOCK) return;
  const Entry &e = lut[(size_t)y * ow + x];
  float o = bicubicAt(pl, e.lens, e.x, e.y);
  if (e.w > 0) o += (bicubicAt(pl, e.lens, e.x2, e.y) - o) * e.w;
  out[(size_t)y * outPitch + x] = (uint8_t)clampTo(o * gain + lift + 0.5f, 0.f, 255.f);
}

__global__ void chromaKernel(const Entry *lut, Plane pl, uint8_t *out, int outPitch, int cw, float gain, float center) {
  int x = blockIdx.x * BLOCK + threadIdx.x, y = blockIdx.y * BLOCK + threadIdx.y;
  if (x >= cw || y >= gridDim.y * BLOCK) return;
  const Entry &e = lut[(size_t)y * cw + x];
  for (int comp = 0; comp < 2; comp++) {
    float o = bilinearAt(pl, e.lens, e.x, e.y, comp);
    if (e.w > 0) o += (bilinearAt(pl, e.lens, e.x2, e.y, comp) - o) * e.w;
    out[(size_t)y * outPitch + x * 2 + comp] = (uint8_t)clampTo((o - center) * gain + 128.f + 0.5f, 0.f, 255.f);
  }
}

__global__ void shrinkKernel(const uint8_t *in, int inPitch, int iw, int ih, uint8_t *out, int outPitch, int ow, int oh, int channels) {
  int x = blockIdx.x * BLOCK + threadIdx.x, y = blockIdx.y * BLOCK + threadIdx.y;
  if (x >= ow || y >= oh) return;
  int x0 = x * iw / ow, x1 = (x + 1) * iw / ow, y0 = y * ih / oh, y1 = (y + 1) * ih / oh;
  int area = (x1 - x0) * (y1 - y0);
  for (int c = 0; c < channels; c++) {
    int sum = 0;
    for (int j = y0; j < y1; j++)
      for (int i = x0; i < x1; i++) sum += in[(size_t)j * inPitch + i * channels + c];
    out[(size_t)y * outPitch + x * channels + c] = (uint8_t)((sum + area / 2) / area);
  }
}

static const int PROXY_W = 2048, PROXY_H = 1024;

struct Output {
  AVBufferRef *pool;
  AVCodecContext *enc;
  AVFormatContext *mux;
  AVStream *ost;
  AVPacket *pkt;
};

static Output makeOutput(AVBufferRef *device, const char *encoder, const char *path, int w, int h, AVRational rate) {
  Output o{};
  o.pool = av_hwframe_ctx_alloc(device);
  AVHWFramesContext *fc = (AVHWFramesContext *)o.pool->data;
  fc->format = AV_PIX_FMT_CUDA;
  fc->sw_format = AV_PIX_FMT_NV12;
  fc->width = w;
  fc->height = h;
  fc->initial_pool_size = 8;
  CHECK(av_hwframe_ctx_init(o.pool));

  const AVCodec *codec = avcodec_find_encoder_by_name(encoder);
  if (!codec) throw std::runtime_error(std::string("this ffmpeg has no ") + encoder);
  o.enc = avcodec_alloc_context3(codec);
  o.enc->width = w;
  o.enc->height = h;
  o.enc->pix_fmt = AV_PIX_FMT_CUDA;
  o.enc->hw_frames_ctx = av_buffer_ref(o.pool);
  o.enc->time_base = av_inv_q(rate);
  o.enc->framerate = rate;
  o.enc->color_range = AVCOL_RANGE_MPEG;
  o.enc->bit_rate = 0;
  // With B-frames a few output frames came out as a neighbouring frame, a different few on every run.
  o.enc->max_b_frames = 0;
  av_opt_set(o.enc->priv_data, "preset", "p4", 0);
  av_opt_set(o.enc->priv_data, "rc", "vbr", 0);
  CHECK(avformat_alloc_output_context2(&o.mux, nullptr, nullptr, path));
  if (o.mux->oformat->flags & AVFMT_GLOBALHEADER) o.enc->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
  return o;
}

static void openOutput(Output &o, const char *path, uint32_t tag, AVRational rate) {
  CHECK(avcodec_open2(o.enc, o.enc->codec, nullptr));
  o.ost = avformat_new_stream(o.mux, nullptr);
  CHECK(avcodec_parameters_from_context(o.ost->codecpar, o.enc));
  o.ost->time_base = o.enc->time_base;
  o.ost->avg_frame_rate = rate;
  o.ost->codecpar->codec_tag = tag;
  CHECK(avio_open(&o.mux->pb, path, AVIO_FLAG_WRITE));
  CHECK(avformat_write_header(o.mux, nullptr));
  o.pkt = av_packet_alloc();
}

static void encode(Output &o, AVFrame *frame) {
  CHECK(avcodec_send_frame(o.enc, frame));
  for (;;) {
    int r = avcodec_receive_packet(o.enc, o.pkt);
    if (r == AVERROR(EAGAIN) || r == AVERROR_EOF) return;
    CHECK(r);
    av_packet_rescale_ts(o.pkt, o.enc->time_base, o.ost->time_base);
    o.pkt->stream_index = o.ost->index;
    CHECK(av_interleaved_write_frame(o.mux, o.pkt));
  }
}

static void finish(Output &o) {
  encode(o, nullptr);
  CHECK(av_write_trailer(o.mux));
  avio_closep(&o.mux->pb);
}

static enum AVPixelFormat pickCuda(AVCodecContext *, const enum AVPixelFormat *fmts) {
  for (; *fmts != AV_PIX_FMT_NONE; fmts++)
    if (*fmts == AV_PIX_FMT_CUDA) return *fmts;
  throw std::runtime_error("the decoder offers no CUDA output");
}

static Entry *uploadLut(const std::vector<Entry> &lut) {
  Entry *dev = nullptr;
  CUDA(cudaMalloc(&dev, lut.size() * sizeof(Entry)));
  CUDA(cudaMemcpy(dev, lut.data(), lut.size() * sizeof(Entry), cudaMemcpyHostToDevice));
  return dev;
}

// Loads the kernels' minimum card (compute 7.5), the decoder's device and both encoders at the sizes a job uses.
static void checkCard() {
  CUDA(cudaSetDevice(0));
  cudaDeviceProp prop{};
  CUDA(cudaGetDeviceProperties(&prop, 0));
  if (prop.major * 10 + prop.minor < 75) throw std::runtime_error(std::string(prop.name) + " is older than GTX 16 / RTX 20");
  void *mem = nullptr;
  CUDA(cudaMalloc(&mem, 1));
  CUDA(cudaFree(mem));
  AVBufferRef *device = nullptr;
  CHECK(av_hwdevice_ctx_create(&device, AV_HWDEVICE_TYPE_CUDA, nullptr, nullptr, USE_CURRENT_CONTEXT));
  const AVRational rate{30, 1};
  struct { const char *name; int w, h; } encoders[] = {{"hevc_nvenc", 5760, 2880}, {"h264_nvenc", PROXY_W, PROXY_H}};
  for (auto &e : encoders) {
    const AVCodec *codec = avcodec_find_encoder_by_name(e.name);
    if (!codec) throw std::runtime_error(std::string("this ffmpeg has no ") + e.name);
    Output o = makeOutput(device, e.name, "check.mp4", e.w, e.h, rate);
    CHECK(avcodec_open2(o.enc, codec, nullptr));
  }
  printf("%s\n", prop.name);
}

static int stitch(int argc, char **argv) try {
  if (argc == 2 && std::string(argv[1]) == "--version") {
    checkCard();
    fflush(stdout);
    _exit(0);
  }
  if (argc < 3) {
    fprintf(stderr, "usage: gpu-stitch input.360 output.mp4 [seconds] [cq] [proxy.mp4]\n");
    return 1;
  }
  const char *src = argv[1], *out = argv[2];
  double seconds = argc > 3 ? atof(argv[3]) : 0;
  const char *cq = argc > 4 ? argv[4] : "26";
  const char *proxyOut = argc > 5 ? argv[5] : nullptr;

  // A context current on this thread, which ffmpeg then shares.
  CUDA(cudaSetDevice(0));
  void *probe = nullptr;
  CUDA(cudaMalloc(&probe, 1));
  CUDA(cudaFree(probe));
  AVBufferRef *device = nullptr;
  CHECK(av_hwdevice_ctx_create(&device, AV_HWDEVICE_TYPE_CUDA, nullptr, nullptr, USE_CURRENT_CONTEXT));

  AVFormatContext *in = nullptr;
  CHECK(avformat_open_input(&in, src, nullptr, nullptr));
  CHECK(avformat_find_stream_info(in, nullptr));
  int lensIndex[2] = {-1, -1}, found = 0;
  for (unsigned i = 0; i < in->nb_streams && found < 2; i++) {
    AVCodecParameters *cp = in->streams[i]->codecpar;
    if (cp->codec_type == AVMEDIA_TYPE_VIDEO && cp->codec_id == AV_CODEC_ID_HEVC && cp->width > cp->height * 3) lensIndex[found++] = (int)i;
  }
  if (found != 2) throw std::runtime_error("expected two HEVC lens tracks");
  AVStream *st0 = in->streams[lensIndex[0]];
  Profile pr = profileFor(st0->codecpar->width, st0->codecpar->height);
  AVRational rate = st0->avg_frame_rate;
  long maxFrames = seconds > 0 ? lround(seconds * rate.num / rate.den) : LONG_MAX;

  AVCodecContext *dec[2];
  for (int l = 0; l < 2; l++) {
    const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_HEVC);
    dec[l] = avcodec_alloc_context3(codec);
    CHECK(avcodec_parameters_to_context(dec[l], in->streams[lensIndex[l]]->codecpar));
    dec[l]->hw_device_ctx = av_buffer_ref(device);
    dec[l]->get_format = pickCuda;
    dec[l]->extra_hw_frames = 8;
    dec[l]->pkt_timebase = in->streams[lensIndex[l]]->time_base;
    CHECK(avcodec_open2(dec[l], codec, nullptr));
  }

  auto t0 = std::chrono::steady_clock::now();
  std::vector<Entry> lutY = buildLut(pr, 1), lutC = buildLut(pr, 2);
  Entry *devY = uploadLut(lutY), *devC = uploadLut(lutC);
  const int ow = pr.face * 3, oh = ow / 2, cw = ow / 2, ch = oh / 2;
  printf("lut %.1fs\n", std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count());

  Output master = makeOutput(device, "hevc_nvenc", out, ow, oh, rate);
  master.enc->rc_max_rate = 400000000;
  master.enc->rc_buffer_size = 800000000;
  av_opt_set(master.enc->priv_data, "cq", cq, 0);
  openOutput(master, out, MKTAG('h', 'v', 'c', '1'), rate);

  Output proxy{};
  if (proxyOut) {
    proxy = makeOutput(device, "h264_nvenc", proxyOut, PROXY_W, PROXY_H, rate);
    proxy.enc->rc_max_rate = 2500000;
    proxy.enc->rc_buffer_size = 5000000;
    proxy.enc->gop_size = (int)lround(av_q2d(rate));
    av_opt_set(proxy.enc->priv_data, "cq", "30", 0);
    av_opt_set(proxy.enc->priv_data, "no-scenecut", "1", 0);
    openOutput(proxy, proxyOut, MKTAG('a', 'v', 'c', '1'), rate);
  }

  AVPacket *pkt = av_packet_alloc();

  std::deque<AVFrame *> ready[2];
  auto drainDecoder = [&](int l) {
    for (;;) {
      AVFrame *f = av_frame_alloc();
      int r = avcodec_receive_frame(dec[l], f);
      if (r == AVERROR(EAGAIN) || r == AVERROR_EOF) { av_frame_free(&f); return; }
      CHECK(r);
      ready[l].push_back(f);
    }
  };

  auto start = std::chrono::steady_clock::now();
  long n = 0;
  bool eof = false;
  while (n < maxFrames) {
    while ((ready[0].empty() || ready[1].empty()) && !eof) {
      int r = av_read_frame(in, pkt);
      if (r == AVERROR_EOF) {
        eof = true;
        for (int l = 0; l < 2; l++) { avcodec_send_packet(dec[l], nullptr); drainDecoder(l); }
        break;
      }
      CHECK(r);
      for (int l = 0; l < 2; l++)
        if (pkt->stream_index == lensIndex[l]) { CHECK(avcodec_send_packet(dec[l], pkt)); drainDecoder(l); }
      av_packet_unref(pkt);
    }
    if (ready[0].empty() || ready[1].empty()) break;
    AVFrame *a = ready[0].front(), *b = ready[1].front();
    ready[0].pop_front();
    ready[1].pop_front();

    AVPixelFormat sw = ((AVHWFramesContext *)a->hw_frames_ctx->data)->sw_format;
    bool wide = sw != AV_PIX_FMT_NV12;
    float maxv = wide ? 1023.f : 255.f;
    bool full = a->color_range == AVCOL_RANGE_JPEG;
    float gainY = full ? 219.f / maxv : 255.f / maxv, lift = full ? 16.f : 0.f;
    float gainC = full ? 224.f / maxv : 255.f / maxv, center = wide ? 512.f : 128.f;

    AVFrame *dst = av_frame_alloc();
    CHECK(av_hwframe_get_buffer(master.pool, dst, 0));
    dst->pts = n;
    dst->color_range = AVCOL_RANGE_MPEG;

    Plane py{{a->data[0], b->data[0]}, {a->linesize[0], b->linesize[0]}, pr.lensW, pr.lensH, maxv, wide};
    Plane pc{{a->data[1], b->data[1]}, {a->linesize[1], b->linesize[1]}, pr.lensW / 2, pr.lensH / 2, maxv, wide};
    dim3 block(BLOCK, BLOCK);
    lumaKernel<<<dim3((ow + BLOCK - 1) / BLOCK, (oh + BLOCK - 1) / BLOCK), block>>>(devY, py, dst->data[0], dst->linesize[0], ow, gainY, lift);
    chromaKernel<<<dim3((cw + BLOCK - 1) / BLOCK, (ch + BLOCK - 1) / BLOCK), block>>>(devC, pc, dst->data[1], dst->linesize[1], cw, gainC, center);
    CUDA(cudaGetLastError());
    CUDA(cudaDeviceSynchronize());
    av_frame_free(&a);
    av_frame_free(&b);

    AVFrame *small = nullptr;
    if (proxyOut) {
      small = av_frame_alloc();
      CHECK(av_hwframe_get_buffer(proxy.pool, small, 0));
      small->pts = n;
      small->color_range = AVCOL_RANGE_MPEG;
      shrinkKernel<<<dim3((PROXY_W + BLOCK - 1) / BLOCK, (PROXY_H + BLOCK - 1) / BLOCK), block>>>(dst->data[0], dst->linesize[0], ow, oh, small->data[0], small->linesize[0], PROXY_W, PROXY_H, 1);
      shrinkKernel<<<dim3((PROXY_W / 2 + BLOCK - 1) / BLOCK, (PROXY_H / 2 + BLOCK - 1) / BLOCK), block>>>(dst->data[1], dst->linesize[1], cw, ch, small->data[1], small->linesize[1], PROXY_W / 2, PROXY_H / 2, 2);
      CUDA(cudaGetLastError());
      CUDA(cudaDeviceSynchronize());
    }

    encode(master, dst);
    av_frame_free(&dst);
    if (small) {
      encode(proxy, small);
      av_frame_free(&small);
    }
    n++;
    if (n % 25 == 0) fprintf(stderr, "frame %ld\n", n);
  }
  finish(master);
  if (proxyOut) finish(proxy);

  double wall = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
  printf("frames %ld  wall %.1fs  %.1f fps\n", n, wall, n / wall);
#ifndef _WIN32
  rusage ru{};
  getrusage(RUSAGE_SELF, &ru);
  printf("cpu %.0fs\n", ru.ru_utime.tv_sec + ru.ru_utime.tv_usec / 1e6 + ru.ru_stime.tv_sec + ru.ru_stime.tv_usec / 1e6);
#endif
  fflush(stdout);
  // A normal return hangs in the CUDA and NVENC teardown, and the file is already closed.
  _exit(0);
} catch (const std::exception &e) {
  fprintf(stderr, "gpu-stitch: %s\n", e.what());
  fflush(stdout);
  _exit(1);
  return 1;
}

#ifdef _WIN32
// libav wants UTF-8 paths; argv would be in the system's code page.
int wmain(int argc, wchar_t **wargv) {
  std::vector<std::string> args;
  for (int i = 0; i < argc; i++) {
    const auto u8 = std::filesystem::path(wargv[i]).u8string();
    args.emplace_back(u8.begin(), u8.end());
  }
  std::vector<char *> argv;
  for (auto &a : args) argv.push_back(a.data());
  argv.push_back(nullptr);
  return stitch(argc, argv.data());
}
#else
int main(int argc, char **argv) { return stitch(argc, argv); }
#endif
