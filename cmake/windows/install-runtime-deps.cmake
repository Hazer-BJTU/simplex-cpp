# Deploy imports of installed project images, independently of test-only binaries.
foreach(image IN LISTS runtime_files)
    execute_process(COMMAND "${VCPKG}" z-applocal "--target-binary=${HOST_BIN}/${image}"
        "--installed-bin-dir=${INSTALLED_BIN}" COMMAND_ERROR_IS_FATAL ANY)
endforeach()
foreach(image IN LISTS plugin_files)
    set(PLUGIN "${HOST_BIN}/${image}")
    include("${CMAKE_CURRENT_LIST_DIR}/deploy-plugin-deps.cmake")
endforeach()
