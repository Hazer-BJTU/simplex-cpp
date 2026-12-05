#include "endpoint/windows_trust.hpp"

#include <cstdlib>
#include <filesystem>
#include <memory>
#include <regex>
#include <stdexcept>
#include <string>
#include <openssl/ssl.h>
#include <openssl/pem.h>
#include "textformat/path.hpp"

namespace endpoint::detail {
namespace {
std::wstring ca_setting(const wchar_t* name) {
    wchar_t* value = nullptr;
    std::size_t length = 0;
    if (_wdupenv_s(&value, &length, name) != 0) throw std::runtime_error("Cannot read TLS trust configuration");
    const std::unique_ptr<wchar_t, decltype(&std::free)> storage(value, &std::free);
    return value ? value : L"";
}

// OpenSSL's hash-directory lookup on Windows calls narrow _stat(), even
// though its PEM reader accepts UTF-8 paths. Read the indexed CA files via
// their native directory names. As with openssl rehash, each hash has one
// certificate (or CRL) per file, numbered contiguously from zero.
void load_ca_directory(X509_STORE* store, const std::filesystem::path& directory) {
    static const std::wregex first_entry(L"([0-9a-fA-F]{8})\\.(r?)0");
    for (const auto& entry : std::filesystem::directory_iterator(directory)) {
        const auto name = entry.path().filename().native();
        std::wsmatch match;
        if (!std::regex_match(name, match, first_entry)) continue;
        const auto hash = std::stoul(match[1], nullptr, 16);
        const bool crl = match[2].length() != 0;
        const auto prefix = name.substr(0, name.size() - 1);
        for (unsigned index = 0; ; ++index) {
            const auto file = directory / (prefix + std::to_wstring(index));
            if (!std::filesystem::is_regular_file(file)) break;
            const auto path = textformat::diagnostic_path(file);
            std::unique_ptr<BIO, decltype(&BIO_free)> input(BIO_new_file(path.c_str(), "rb"), &BIO_free);
            if (!input) throw std::runtime_error("Cannot open SSL_CERT_DIR file: " + path);
            if (crl) {
                std::unique_ptr<X509_CRL, decltype(&X509_CRL_free)> list(
                    PEM_read_bio_X509_CRL(input.get(), nullptr, nullptr, nullptr), &X509_CRL_free);
                if (!list) throw std::runtime_error("Invalid SSL_CERT_DIR CRL: " + path);
                if (X509_NAME_hash(X509_CRL_get_issuer(list.get())) == hash && !X509_STORE_add_crl(store, list.get()))
                    throw std::runtime_error("Cannot add SSL_CERT_DIR CRL: " + path);
            } else {
                std::unique_ptr<X509, decltype(&X509_free)> cert(
                    PEM_read_bio_X509_AUX(input.get(), nullptr, nullptr, nullptr), &X509_free);
                if (!cert) throw std::runtime_error("Invalid SSL_CERT_DIR certificate: " + path);
                if (X509_subject_name_hash(cert.get()) == hash && !X509_STORE_add_cert(store, cert.get()))
                    throw std::runtime_error("Cannot add SSL_CERT_DIR certificate: " + path);
            }
        }
    }
}
}

void configure_windows_trust(SSL_CTX* context) {
    const auto file = ca_setting(L"SSL_CERT_FILE");
    const auto directories = ca_setting(L"SSL_CERT_DIR");
    auto* store = SSL_CTX_get_cert_store(context);
    if (file.empty() && directories.empty()) {
        if (X509_STORE_load_store(store, "org.openssl.winstore:") != 1)
            throw std::runtime_error("Cannot load Windows ROOT certificates through OpenSSL");
        return;
    }
    if (!file.empty() && !X509_STORE_load_file(store, textformat::diagnostic_path(file).c_str()))
        throw std::runtime_error("Cannot load TLS trust from SSL_CERT_FILE");
    for (std::size_t start = 0; start < directories.size();) {
        const auto end = directories.find(L';', start);
        const auto dir = directories.substr(start, end - start);
        if (!dir.empty()) {
            try { load_ca_directory(store, dir); }
            catch (const std::filesystem::filesystem_error& error) {
                throw std::runtime_error("Cannot read SSL_CERT_DIR directory " + textformat::diagnostic_path(dir)
                    + " (error " + std::to_string(error.code().value()) + ")");
            }
        }
        if (end == std::wstring::npos) break;
        start = end + 1;
    }
}
} // namespace endpoint::detail
