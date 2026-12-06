// Lookup table for one plane: where each equirectangular pixel reads in the two lenses.
// The projection comes from ffmpeg's own v360, so the geometry matches the CPU stitch.
#pragma once
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <stdexcept>
#include <string>
#include <vector>
#include <unistd.h>

struct Entry {
  float x, y;  // read position in the lens, in pixels
  float x2;    // second read position across the overlap strip
  float w;     // weight of x2, 0 outside the strip
  int lens;    // 0 front, 1 back
};

// A track is side face, centre face, side face. A side face is stored `overlap` columns wider than a face:
// lens A in its left half, lens B in its right half, both carrying the `overlap` columns around the seam.
// The same layout as PROFILES in src/gopro.js: 96 measured on MAX 2, 32 published for the original MAX.
struct Profile {
  int lensW, lensH, face, overlap;
  int side() const { return face + overlap; }
  int keep() const { return (face - overlap) / 2; }  // columns taken from one lens alone before the crossfade
};

inline Profile profileFor(int w, int h) {
  if (w == 5952 && h == 1920) return {5952, 1920, 1920, 96};
  if (w == 4096 && h == 1344) return {4096, 1344, 1344, 32};
  throw std::runtime_error("unknown lens size " + std::to_string(w) + "x" + std::to_string(h));
}

// Runs one coordinate ramp through v360 and returns the mapped values.
inline std::vector<uint16_t> v360Ramp(const std::vector<uint16_t> &ramp, int w, int h, int ow, int oh, const char *interp) {
  char in[] = "/tmp/d360rampXXXXXX";
  int fd = mkstemp(in);
  if (fd < 0) throw std::runtime_error("cannot make a temp file");
  if (write(fd, ramp.data(), ramp.size() * 2) != (ssize_t)(ramp.size() * 2)) throw std::runtime_error("cannot write the ramp");
  close(fd);
  char cmd[600];
  snprintf(cmd, sizeof cmd,
           "ffmpeg -hide_banner -loglevel error -f rawvideo -pix_fmt gray16le -s %dx%d -i %s "
           "-vf v360=input=eac:output=equirect:interp=%s:w=%d:h=%d:yaw=0:pitch=0:roll=0 -f rawvideo -pix_fmt gray16le -",
           w, h, in, interp, ow, oh);
  FILE *p = popen(cmd, "r");
  if (!p) throw std::runtime_error("cannot start ffmpeg");
  std::vector<uint16_t> out((size_t)ow * oh);
  size_t got = fread(out.data(), 2, out.size(), p);
  pclose(p);
  unlink(in);
  if (got != out.size()) throw std::runtime_error("v360 returned a short map");
  return out;
}

// `sub` is 1 for luma and 2 for chroma.
inline std::vector<Entry> buildLut(const Profile &pr, int sub) {
  const int face = pr.face / sub, overlap = pr.overlap / sub, keep = pr.keep() / sub;
  const int w = face * 3, h = face * 2, ow = face * 3, oh = ow / 2;
  const float kx = 10, ky = 16;
  std::vector<uint16_t> rx((size_t)w * h), ry((size_t)w * h);
  for (int y = 0; y < h; y++)
    for (int x = 0; x < w; x++) {
      rx[(size_t)y * w + x] = (uint16_t)(x * kx);
      ry[(size_t)y * w + x] = (uint16_t)(y * ky);
    }
  auto xl = v360Ramp(rx, w, h, ow, oh, "linear"), xn = v360Ramp(rx, w, h, ow, oh, "near");
  auto yl = v360Ramp(ry, w, h, ow, oh, "linear"), yn = v360Ramp(ry, w, h, ow, oh, "near");
  std::vector<Entry> lut((size_t)ow * oh);
  for (size_t i = 0; i < lut.size(); i++) {
    // Across a cube-face edge the linear ramp mixes unrelated faces, and near is right there.
    float ex = std::fabs((float)xl[i] - xn[i]) / kx > 1.5f ? xn[i] / kx : xl[i] / kx;
    float ey = std::fabs((float)yl[i] - yn[i]) / ky > 1.5f ? yn[i] / ky : yl[i] / ky;
    Entry e{};
    e.lens = ey >= face ? 1 : 0;
    e.y = e.lens ? ey - face : ey;
    if (ex >= face && ex < 2 * face) {
      e.x = ex + overlap;  // centre face, after the left side face's extra columns
    } else {
      // Side face: true column `rel` is lens A below the seam, lens B (stored `overlap` further on) above it,
      // and between them a linear crossfade weighted at each column's centre, as SEAM_FADE in src/gopro.js.
      const float base = ex < face ? 0 : 2 * face + overlap, rel = ex < face ? ex : ex - 2 * face;
      if (rel < keep) e.x = base + rel;
      else if (rel >= keep + overlap) e.x = base + rel + overlap;
      else {
        e.x = base + rel;
        e.x2 = base + rel + overlap;
        e.w = std::fmin(1.f, std::fmax(0.f, (rel - keep + 0.5f) / overlap));
      }
    }
    lut[i] = e;
  }
  return lut;
}
