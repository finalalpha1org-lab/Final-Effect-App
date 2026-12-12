#include "../include/fe_heap.hpp"
#include "../include/fe_portable.hpp"

/* The allocator behind fe_heap.hpp. One translation unit, so that a native
 * build of the C++ tests links the same implementation the artifact uses
 * instead of a stub that would let a bad allocation pass unnoticed. */

#if defined(__wasm__)
extern "C" unsigned char __heap_base;
#endif

namespace {

#if defined(__wasm__)

/* decltype(sizeof(0)) is size_t without a libc header. */
using mem_size_t = decltype(sizeof(0));

/* The two intrinsics that only exist on wasm32. They are the reason this file
   is the one place allowed to name __builtin_wasm_*: there is no portable
   spelling of "grow the linear memory", so the alternative would be an ifdef
   in every kernel instead of here. */
inline uintptr_t heap_floor() { return reinterpret_cast<uintptr_t>(&__heap_base); }
inline mem_size_t memory_pages() { return __builtin_wasm_memory_size(0); }
inline bool memory_grow(mem_size_t pages) {
  return __builtin_wasm_memory_grow(0, pages) != static_cast<mem_size_t>(-1);
}
inline uintptr_t heap_ceiling() { return static_cast<uintptr_t>(memory_pages()) * 65536u; }
inline bool heap_grow_above(uintptr_t end) {
  const uintptr_t have = heap_ceiling();
  if (end <= have) return true;
  const uintptr_t pages = (end - have + 65535u) / 65536u;
  if (pages > 4096u) return false; /* 256 MB in one request is a bug, not a frame */
  return memory_grow(static_cast<mem_size_t>(pages));
}

#else

/* Native builds (the C++ unit tests) have no linear memory to grow, so the same
 * contract is met from a fixed block. 64 MB is above every kernel's working
 * set; a test that asks for more is a test that would fail on wasm too.
 *
 * It is one heap block, which is the kind of thing a linker is entitled to
 * fold together with other large blocks and a garbage collector is entitled to
 * free - except that neither happens to a static array whose address is taken.
 * `volatile` on the first byte is the belt-and-braces form MSVC's own
 * documentation recommends for a reserved region. */
constexpr uint32_t kHostHeapBytes = 64u * 1024u * 1024u;
alignas(16) static uint8_t g_host_heap[kHostHeapBytes];
/* A write to the first byte *is* the reference that stops a linker or a
   collector from dropping the block, so make it a write. Declaring it and never
   reading it is what clang++'s -Wunused-variable objects to, and with -Werror
   that is the build. */
static volatile uint8_t g_host_heap_keepalive = 0;
inline uintptr_t heap_floor() {
  g_host_heap_keepalive = g_host_heap[0];
  return reinterpret_cast<uintptr_t>(g_host_heap);
}
inline uintptr_t heap_ceiling() { return heap_floor() + kHostHeapBytes; }
inline bool heap_grow_above(uintptr_t end) { return end <= heap_ceiling(); }

#endif

uintptr_t g_heap_cursor = 0;

inline uintptr_t heap_start() { return (heap_floor() + 15u) & ~static_cast<uintptr_t>(15u); }

} // namespace

void* fe::heap::alloc(uint32_t bytes, uint32_t alignment) {
  if (bytes == 0) return nullptr;
  if (alignment < 16u) alignment = 16u;
  uintptr_t p = (g_heap_cursor == 0) ? heap_start() : g_heap_cursor;
  p = (p + (alignment - 1u)) & ~static_cast<uintptr_t>(alignment - 1u);
  const uintptr_t end = p + bytes;
  if (!heap_grow_above(end)) return nullptr;
  if (end > heap_ceiling()) return nullptr;
  g_heap_cursor = end;
  return reinterpret_cast<void*>(p);
}

uint32_t fe::heap::used(void) {
  if (g_heap_cursor == 0) return 0;
  return static_cast<uint32_t>(g_heap_cursor - heap_start());
}

uint32_t fe::heap::capacity(void) {
  return static_cast<uint32_t>(heap_ceiling() - heap_floor());
}

uint32_t fe::heap::mark(void) {
  return used();
}

void fe::heap::rewind(uint32_t mark_used) {
  /* Nothing to do before the first allocation: the cursor is still 0 and the
     start is computed on demand. */
  if (g_heap_cursor == 0) return;
  const uintptr_t start = heap_start();
  const uintptr_t want = start + mark_used;
  /* A mark past the cursor is a caller error, not a reason to move the cursor
     forward: leave the heap alone and let the next alloc come back out of the
     region that is actually in use. */
  if (want < start || want > g_heap_cursor) return;
  g_heap_cursor = (mark_used == 0) ? 0 : want;
}
