cmake_minimum_required(VERSION 3.16)
project(FinalEffectCoreEngine VERSION 1.0.0 LANGUAGES CXX)

# The same engine builds three ways:
#
#   1. a freestanding wasm32 module for the browser (scripts/build-cpp-wasm.mjs,
#      which drives Clang through Zig - no CMake, no libc, no imports);
#   2. a native static library plus the C++ unit tests (this file, any host
#      toolchain: MSVC on Windows, GCC or Clang on Linux/macOS);
#   3. an Emscripten binary, if someone wants one, through -DEMSCRIPTEN=1.
#
# All three read cpp/sources.cmake, so the set of translation units cannot
# differ between the artifact that ships and the build the tests run against.

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

option(FE_BUILD_TESTS "Build and register the native C++ test suites" ON)
option(FE_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" OFF)
option(FE_BUILD_SHARED "Also build the engine as a shared library" OFF)

include(cpp/sources.cmake)
# The allocator is listed here as well as in cpp/sources.cmake so that a build
# system, a reader and a test can all find it: a kernel that allocates and a
# CMake target that forgot fe_heap.cpp is a link error at best. It is the same
# path as the one in the generated list, not a second source of truth.
list(APPEND FE_CORE_SOURCES cpp/src/fe_heap.cpp)
list(REMOVE_DUPLICATES FE_CORE_SOURCES)

# ---- the engine ------------------------------------------------------------

add_library(fe_core_engine STATIC ${FE_CORE_SOURCES})
add_library(FE::Core ALIAS fe_core_engine)
target_include_directories(fe_core_engine PUBLIC
  $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/cpp/include>
  $<INSTALL_INTERFACE:include>)

# One warning policy per compiler, because the three disagree about almost
# every flag. The engine is freestanding C++20 with no exceptions and no RTTI,
# so those are turned off everywhere rather than only in the wasm build - a
# native build that allows `throw` would let code into the tree that the
# artifact cannot compile.
target_compile_features(fe_core_engine PUBLIC cxx_std_20)
target_compile_options(fe_core_engine PRIVATE
  $<$<CXX_COMPILER_ID:MSVC>:/W4 /permissive- /Zc:__cplusplus /GR- /EHs-c- /D_HAS_EXCEPTIONS=0>
  $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-Wall -Wextra -Wpedantic -fno-exceptions -fno-rtti>)
if(FE_WARNINGS_AS_ERRORS)
  target_compile_options(fe_core_engine PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/WX>
    $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-Werror>)
endif()

set_target_properties(fe_core_engine PROPERTIES
  POSITION_INDEPENDENT_CODE ON
  CXX_VISIBILITY_PRESET hidden
  VISIBILITY_INLINES_HIDDEN ON)
source_group(TREE ${CMAKE_CURRENT_SOURCE_DIR}/cpp FILES ${FE_CORE_SOURCES})

if(FE_BUILD_SHARED)
  add_library(fe_core_engine_shared SHARED ${FE_CORE_SOURCES})
  target_include_directories(fe_core_engine_shared PUBLIC
    $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/cpp/include>)
  target_compile_features(fe_core_engine_shared PUBLIC cxx_std_20)
  target_compile_options(fe_core_engine_shared PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/EHsc /GR->$<NOT:$<CXX_COMPILER_ID:MSVC>>:-fno-rtti>)
  set_target_properties(fe_core_engine_shared PROPERTIES OUTPUT_NAME fe_core_engine)
endif()

# ---- tests -----------------------------------------------------------------

if(FE_BUILD_TESTS)
  enable_testing()

  # Both suites call kernels while setting up and check the result with
  # `assert`, so the tests themselves undefine NDEBUG (see the note at the top
  # of each file). Nothing here may quietly turn a Release build's assertions
  # off, because that turns the setup calls off with them.
  foreach(suite fe_core_tests fe_editmesh_tests)
    add_executable(${suite} cpp/tests/${suite}.cpp)
    target_link_libraries(${suite} PRIVATE fe_core_engine)
    target_compile_options(${suite} PRIVATE
      $<$<CXX_COMPILER_ID:MSVC>:/W4>
      $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-Wall -Wextra>)
    add_test(NAME ${suite} COMMAND ${suite})
  endforeach()
endif()

# ---- header hygiene --------------------------------------------------------

# Every public header must compile on its own. A header that only works when
# another one is included first is a header that breaks the moment a kernel
# includes it in a different order, and it is cheap to prove here rather than
# discover after a merge.
if(FE_BUILD_TESTS AND NOT MSVC)
  file(GLOB FE_PUBLIC_HEADERS CONFIGURE_DEPENDS
    ${CMAKE_CURRENT_SOURCE_DIR}/cpp/include/*.h
    ${CMAKE_CURRENT_SOURCE_DIR}/cpp/include/*.hpp)
  add_custom_target(fe_header_check
    COMMAND ${CMAKE_COMMAND}
      -DHEADERS=${FE_PUBLIC_HEADERS}
      -DCXX=${CMAKE_CXX_COMPILER}
      -DINCLUDE_DIR=${CMAKE_CURRENT_SOURCE_DIR}/cpp/include
      -DSTANDARD=${CMAKE_CXX_STANDARD}
      -P ${CMAKE_CURRENT_SOURCE_DIR}/cmake/CheckHeaders.cmake
    COMMENT "Checking that every public header compiles on its own"
    VERBATIM)
  add_test(NAME fe_header_check
    COMMAND ${CMAKE_COMMAND}
      -DHEADERS=${FE_PUBLIC_HEADERS}
      -DCXX=${CMAKE_CXX_COMPILER}
      -DINCLUDE_DIR=${CMAKE_CURRENT_SOURCE_DIR}/cpp/include
      -DSTANDARD=${CMAKE_CXX_STANDARD}
      -P ${CMAKE_CURRENT_SOURCE_DIR}/cmake/CheckHeaders.cmake)
endif()

# ---- install ---------------------------------------------------------------

include(GNUInstallDirs)
install(TARGETS fe_core_engine EXPORT FinalEffectCoreTargets
  ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR}
  LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
  RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(DIRECTORY cpp/include/ DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
install(EXPORT FinalEffectCoreTargets
  FILE FinalEffectCoreTargets.cmake
  NAMESPACE FE::
  DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/FinalEffectCore)
