vcpkg_from_github(
    OUT_SOURCE_PATH SOURCE_PATH
    REPO pboettch/json-schema-validator
    REF "${VERSION}"
    SHA512 2693df0a7c60818d7df19e93f5ff39ce88e250455fc5aa92c41b23c9d12e764218fafe903504ea4caae8f355b6c390e962a0c031a1ba2450bfc5659b6ff83d9a
)
vcpkg_cmake_configure(
    SOURCE_PATH "${SOURCE_PATH}"
    OPTIONS
        -DJSON_VALIDATOR_INSTALL=ON
        -DJSON_VALIDATOR_BUILD_TESTS=OFF
        -DJSON_VALIDATOR_BUILD_EXAMPLES=OFF
)
vcpkg_cmake_install()
vcpkg_cmake_config_fixup(PACKAGE_NAME nlohmann_json_schema_validator
    CONFIG_PATH lib/cmake/nlohmann_json_schema_validator)
file(REMOVE_RECURSE "${CURRENT_PACKAGES_DIR}/debug/include")
vcpkg_install_copyright(FILE_LIST "${SOURCE_PATH}/LICENSE"
    "${CMAKE_CURRENT_LIST_DIR}/../../../../third_party/license/json-schema-validator/smtp-address-validator.MIT")
