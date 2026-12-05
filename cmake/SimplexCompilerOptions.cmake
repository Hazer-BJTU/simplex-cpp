# Each module applies these options privately to the targets that need them.
# Only the existing Release optimization and MSVC language settings are global.
if(MSVC)
    # CMake supplies debug information and disables optimization in Debug.
    set(SIMPLEX_DEBUG_COMPILE_OPTIONS "$<$<CONFIG:Debug>:/W4>")
    set(SIMPLEX_STRICT_WARNINGS /W4)
    set(SIMPLEX_NO_DEPRECATION_WARNINGS /wd4996)
    set(SIMPLEX_PTHREAD_COMPILE_OPTION "")

    # Provider and coroutine translation units exceed the default COFF section limit.
    add_compile_options(/utf-8 "$<$<COMPILE_LANGUAGE:CXX>:/Zc:__cplusplus;/bigobj>")
else()
    set(SIMPLEX_DEBUG_COMPILE_OPTIONS "$<$<CONFIG:Debug>:-g;-Wall;-Wextra;-O0>")
    set(SIMPLEX_STRICT_WARNINGS -Wall -Wextra -Wpedantic)
    set(SIMPLEX_NO_DEPRECATION_WARNINGS -Wno-deprecated-declarations)
    set(SIMPLEX_PTHREAD_COMPILE_OPTION -pthread)

    set(SIMPLEX_RELEASE_OPTIMIZATION "-Os" CACHE STRING
        "Release optimization level (-O3 or -Os)")
    set_property(CACHE SIMPLEX_RELEASE_OPTIMIZATION PROPERTY STRINGS "-O3" "-Os")
    if(NOT SIMPLEX_RELEASE_OPTIMIZATION MATCHES "^-O(3|s)$")
        message(FATAL_ERROR "SIMPLEX_RELEASE_OPTIMIZATION must be -O3 or -Os")
    endif()
    add_compile_options($<$<CONFIG:Release>:${SIMPLEX_RELEASE_OPTIMIZATION}>)
endif()
