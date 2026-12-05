add_library(fileio_lib SHARED src/child_path.cpp src/path_links.cpp src/base64.cpp)
if(WIN32)
    target_sources(fileio_lib PRIVATE src/windows/file.cpp src/windows/rename.cpp src/windows/publication.cpp
        src/windows/reading.cpp src/windows/replacement.cpp src/windows/locks.cpp)
    target_compile_definitions(fileio_lib PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN _WIN32_WINNT=0x0A00)
    target_link_libraries(fileio_lib PRIVATE advapi32 bcrypt ntdll pathcch)
else()
    target_sources(fileio_lib PRIVATE src/atomic_write.cpp src/new_file.cpp
        src/directory_tree_lock.cpp src/session_lock.cpp src/read_prefix.cpp
        src/replace_existing.cpp src/streaming.cpp src/staged_replace.cpp)
endif()
target_include_directories(fileio_lib PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
set_target_properties(fileio_lib PROPERTIES OUTPUT_NAME simplex_fileio)
target_compile_options(fileio_lib PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")

if(BUILD_TESTS)
    add_subdirectory(test)
endif()
