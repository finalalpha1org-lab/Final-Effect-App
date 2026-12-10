#ifndef FE_PORTABLE_HPP
#define FE_PORTABLE_HPP

/* One place where the engine talks to a compiler instead of to C++.
 *
 * The tree is built by four toolchains: Clang (through Zig, for the wasm32
 * freestanding artifact), GCC and Clang (native tests and Linux builds), MSVC
 * (the Windows build the studio ships to desktop), and Emscripten if anyone
 * wants that path. Three of them share the __builtin_* vocabulary; MSVC shares
 * none of it.
 *
 * So every intrinsic the engine needs gets one name here, and each compiler
 * family gets one implementation. Nothing else in cpp/ may call __builtin_* -
 * tests/cpp-build-parity.test.mjs enforces that, because a stray builtin in a
 * kernel is a Windows build that fails six months later.
 *
 * What is deliberately not here: anything that needs a header. No <cmath>, no
 * <string.h>, no <math.h>. The wasm build is -nostdlib with zero imports, so a
 * header that pulls in libm makes the artifact unlinkable; and MSVC's own
 * intrinsics for these functions are declared in <intrin.h>, which is why a few
 * of the MSVC branches below are written out by hand instead. */

#include <stdint.h>
#include <stddef.h>

namespace fe {

#if defined(_MSC_VER) && !defined(__clang__)
#define FE_COMPILER_MSVC 1
#else
#define FE_COMPILER_MSVC 0
#endif

#if defined(__wasm__)
#define FE_TARGET_WASM 1
#else
#define FE_TARGET_WASM 0
#endif

/* ---- bit-level reinterpretation ----------------------------------------- */

/* memcpy into a same-sized object: the one form the optimiser always folds to
 * a register move, and the only one that is defined behaviour for a type pun.
 *
 * The MSVC branch cannot use __builtin_memcpy - MSVC has no such thing - and it
 * must not reach for ::memcpy either: this header is also compiled freestanding
 * for wasm. std::bit_cast is C++20 and header-only, so it costs nothing there. */
#if FE_COMPILER_MSVC
/* A byte copy through unsigned char is what memcpy does and what the type pun
   is allowed to be; cl folds the four-byte loop to a single register move at
   /O2, so this costs nothing against the builtin it replaces. Written out
   rather than calling ::memcpy because this header is also compiled
   freestanding for wasm, where there is no C runtime to call. */
inline uint32_t float_bits(float value) {
  uint32_t bits = 0;
  const unsigned char* from = reinterpret_cast<const unsigned char*>(&value);
  unsigned char* to = reinterpret_cast<unsigned char*>(&bits);
  for (unsigned i = 0; i < sizeof(bits); ++i) to[i] = from[i];
  return bits;
}
inline float bits_float(uint32_t bits) {
  float value = 0.0f;
  const unsigned char* from = reinterpret_cast<const unsigned char*>(&bits);
  unsigned char* to = reinterpret_cast<unsigned char*>(&value);
  for (unsigned i = 0; i < sizeof(value); ++i) to[i] = from[i];
  return value;
}
inline uint64_t double_bits(double value) {
  uint64_t bits = 0;
  const unsigned char* from = reinterpret_cast<const unsigned char*>(&value);
  unsigned char* to = reinterpret_cast<unsigned char*>(&bits);
  for (unsigned i = 0; i < sizeof(bits); ++i) to[i] = from[i];
  return bits;
}
inline double bits_double(uint64_t bits) {
  double value = 0.0;
  const unsigned char* from = reinterpret_cast<const unsigned char*>(&bits);
  unsigned char* to = reinterpret_cast<unsigned char*>(&value);
  for (unsigned i = 0; i < sizeof(value); ++i) to[i] = from[i];
  return value;
}
#else
inline uint32_t float_bits(float value) {
  uint32_t bits = 0;
  __builtin_memcpy(&bits, &value, sizeof(bits));
  return bits;
}
inline float bits_float(uint32_t bits) {
  float value = 0.0f;
  __builtin_memcpy(&value, &bits, sizeof(value));
  return value;
}
inline uint64_t double_bits(double value) {
  uint64_t bits = 0;
  __builtin_memcpy(&bits, &value, sizeof(bits));
  return bits;
}
inline double bits_double(uint64_t bits) {
  double value = 0.0;
  __builtin_memcpy(&value, &bits, sizeof(value));
  return value;
}
#endif

/* ---- scalar float intrinsics -------------------------------------------- */

/* SSE's sqrt and round instructions are exactly these functions, and both
 * compilers lower the builtins to them (or to a call on wasm, which the linker
 * resolves against fe_wasm_exports.cpp's own sqrtf). MSVC has the SSE
 * intrinsics in <intrin.h>; they are reached through the C runtime there, which
 * a native Windows build links anyway. */
#if FE_COMPILER_MSVC
float hardware_sqrtf(float x);
double hardware_sqrt(double x);
#else
inline float hardware_sqrtf(float x) { return __builtin_sqrtf(x); }
inline double hardware_sqrt(double x) { return __builtin_sqrt(x); }
#endif

#if !FE_COMPILER_MSVC
inline float absf(float x) { return __builtin_fabsf(x); }
inline bool isfinitef(float x) { return __builtin_isfinite(x); }
/* The double companion to isfinitef, and deliberately not an overload of it:
   `isfinite` is a macro in <math.h> on both glibc and MSVC, so a function by
   that name is a redefinition waiting for whoever includes the header second.
   Passing a double to isfinitef narrows it, and a double above FLT_MAX narrows
   to infinity - a finite value reported as non-finite. C4244 is what pointed at
   the call site. */
inline bool isfinite_d(double x) { return __builtin_isfinite(x); }
#endif

/* ---- scalar double intrinsics ------------------------------------------- */

#if FE_COMPILER_MSVC
double hardware_floor(double x);
double hardware_trunc(double x);
double hardware_fabs(double x);
double hardware_ceil(double x);
#else
inline double hardware_floor(double x) { return __builtin_floor(x); }
inline double hardware_trunc(double x) { return __builtin_trunc(x); }
inline double hardware_fabs(double x) { return __builtin_fabs(x); }
inline double hardware_ceil(double x) { return __builtin_ceil(x); }
#endif

/* ---- infinities and NaN, without <math.h> ------------------------------- */

/* The bit patterns are fixed by IEEE-754 and the same on every target the
 * engine builds for; the sign of a NaN does not matter to any caller here
 * (they only ask `x != x` or print it). */
constexpr uint32_t kFloatInfBits = 0x7F800000u;
constexpr uint32_t kFloatQnanBits = 0x7FC00000u;
constexpr uint64_t kDoubleInfBits = 0x7FF0000000000000ull;
constexpr uint64_t kDoubleQnanBits = 0x7FF8000000000000ull;

/* `volatile` would be a lie and a pessimisation; a function-scope object whose
 * address escapes nowhere still folds to the constant, and this form compiles
 * identically on all four toolchains. */
inline float inf_f() { return bits_float(kFloatInfBits); }
inline float nan_f() { return bits_float(kFloatQnanBits); }
inline double inf() { return bits_double(kDoubleInfBits); }
inline double nan() { return bits_double(kDoubleQnanBits); }

/* ---- the two wasm-only intrinsics --------------------------------------- */

/* Memory size and growth exist only on wasm32; fe_heap.cpp uses them behind
 * FE_TARGET_WASM. Declaring them here keeps the `__builtin_` spelling in one
 * file even for the target-specific pair. */

} // namespace fe
#if FE_COMPILER_MSVC
/* -------------------------------------------------------------------------
 * MSVC
 *
 * The declarations above are implemented here rather than in a .cpp so the
 * engine stays header-only for these few functions and a kernel never has to
 * link an extra object. <intrin.h> is the only Microsoft header involved; it
 * is freestanding enough to include from a static library and it does not pull
 * in the C runtime.
 * ---------------------------------------------------------------------- */
#include <intrin.h>

namespace fe {

/* _mm_sqrt_* are the SSE/SSE2 instructions, which are baseline on x64 and on
 * every ARM64 target Windows supports through the same intrinsics. The scalar
 * round/floor intrinsics (_mm_floor_sd, _mm_trunc_sd) map to SSE4.1, so the
 * portable instruction sequence below is used instead: subtracting the
 * truncated integer conversion is exact for the magnitudes the engine handles,
 * and a value too large for int64 has no fractional part to lose anyway. */
inline float hardware_sqrtf(float x) { return _mm_cvtss_f32(_mm_sqrt_ss(_mm_set_ss(x))); }
inline double hardware_sqrt(double x) { return _mm_cvtsd_f64(_mm_sqrt_sd(_mm_setzero_pd(), _mm_set_sd(x))); }

inline double hardware_trunc(double x) {
  if (!(x == x)) return x;                       /* NaN */
  if (x >= 4503599627370496.0 || x <= -4503599627370496.0) return x;  /* 2^52: no fraction */
  const double t = static_cast<double>(static_cast<int64_t>(x));
  return t;
}

inline double hardware_floor(double x) {
  const double t = hardware_trunc(x);
  return (t > x) ? t - 1.0 : t;
}

inline double hardware_ceil(double x) {
  const double t = hardware_trunc(x);
  return (t < x) ? t + 1.0 : t;
}

inline double hardware_fabs(double x) {
  return bits_double(double_bits(x) & 0x7FFFFFFFFFFFFFFFull);
}

inline float absf(float x) { return bits_float(float_bits(x) & 0x7FFFFFFFu); }

inline bool isfinitef(float x) {
  /* Both infinities and every NaN have all exponent bits set. */
  return (float_bits(x) & 0x7F800000u) != 0x7F800000u;
}

inline bool isfinite_d(double x) {
  /* Same test at double width: every infinity and NaN has all eleven exponent
     bits set. */
  return (double_bits(x) & 0x7FF0000000000000ull) != 0x7FF0000000000000ull;
}

} // namespace fe
#endif /* FE_COMPILER_MSVC */

#endif /* FE_PORTABLE_HPP */
