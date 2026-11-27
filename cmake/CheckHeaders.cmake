# Compiles each header in HEADERS on its own, as its own translation unit.
#
# A header that needs another one included before it works by accident: the
# kernel that includes it second compiles, and the one that includes it first
# does not. This is the cheapest test in the suite and it catches that class of
# mistake before a merge does.
if(NOT HEADERS)
  message(FATAL_ERROR "HEADERS was not set")
endif()

foreach(header IN LISTS HEADERS)
  execute_process(
    COMMAND ${CXX} -std=c++${STANDARD} -fsyntax-only -I${INCLUDE_DIR} -xc++ ${header}
    RESULT_VARIABLE result
    OUTPUT_VARIABLE out
    ERROR_VARIABLE err)
  if(NOT result EQUAL 0)
    message(FATAL_ERROR "${header} does not compile on its own:\n${err}")
  endif()
endforeach()
message(STATUS "every public header compiles on its own")
