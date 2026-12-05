cmake_minimum_required(VERSION 3.20)

# vcpkg deploys recursively beside the PE image it inspects. Give it a
# temporary link to that same image in the host directory so its deployment
# hooks and concurrent-copy handling operate on the real runtime layout.
file(MAKE_DIRECTORY "${HOST_BIN}")
string(SHA256 id "${PLUGIN}")
set(image "${HOST_BIN}/.simplex-applocal-${id}.dll")
file(CREATE_LINK "${PLUGIN}" "${image}" COPY_ON_ERROR)
execute_process(COMMAND "${VCPKG}" z-applocal
    "--target-binary=${image}" "--installed-bin-dir=${INSTALLED_BIN}"
    RESULT_VARIABLE result)
file(REMOVE "${image}")
if(NOT result STREQUAL "0")
    message(FATAL_ERROR "Could not deploy runtime dependencies for ${PLUGIN}: ${result}")
endif()
