set(VCPKG_TARGET_ARCHITECTURE x64)
set(VCPKG_CRT_LINKAGE dynamic)
set(VCPKG_LIBRARY_LINKAGE dynamic)

# Only their owning Simplex DLL should carry these implementations.
if(PORT STREQUAL "yaml-cpp" OR PORT STREQUAL "json-schema-validator")
    set(VCPKG_LIBRARY_LINKAGE static)
endif()
