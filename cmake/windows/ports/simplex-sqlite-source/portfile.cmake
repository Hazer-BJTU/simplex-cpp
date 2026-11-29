vcpkg_download_distfile(archive
    URLS "https://www.sqlite.org/2026/sqlite-amalgamation-3540000.zip"
    FILENAME "sqlite-amalgamation-3540000.zip"
    SHA512 49fabc986547b7f83b238e1fe9705a9cefc403bdecba3e82ce879d204919f3f7ca91b5a91f1880c62105ccffa362eb84265b0efc618facd90429fdb0aa38260b)
vcpkg_extract_source_archive(source ARCHIVE "${archive}")
file(INSTALL "${source}/sqlite3.c" "${source}/sqlite3.h"
    DESTINATION "${CURRENT_PACKAGES_DIR}/share/${PORT}")
vcpkg_install_copyright(FILE_LIST "${CMAKE_CURRENT_LIST_DIR}/../../../../third_party/license/sqlite/PUBLIC-DOMAIN.txt")
