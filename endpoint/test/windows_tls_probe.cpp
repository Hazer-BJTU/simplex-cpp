#include "endpoint/https_stream.hpp"
#include <cstdio>
#include <iomanip>
#include <iostream>

int main(int argc, char** argv) {
    try {
        if (argc == 2 && std::string_view(argv[1]) == "connect") {
            boost::asio::io_context io;
            auto result = boost::asio::co_spawn(io, endpoint::connect_stream_flavour<endpoint::https_stream>::connect(
                io.get_executor(), "127.0.0.1", "1"), boost::asio::use_future);
            io.run();
            result.get();
            return 0;
        }
        auto* context = endpoint::get_global_ssl_context().native_handle();
        if (!(SSL_CTX_get_verify_mode(context) & SSL_VERIFY_PEER)) return 2;
        std::unique_ptr<X509, decltype(&X509_free)> cert(PEM_read_X509(stdin, nullptr, nullptr, nullptr), &X509_free);
        std::unique_ptr<X509_STORE_CTX, decltype(&X509_STORE_CTX_free)> check(X509_STORE_CTX_new(), &X509_STORE_CTX_free);
        if (!cert || !check || !X509_STORE_CTX_init(check.get(), SSL_CTX_get_cert_store(context), cert.get(), nullptr)) return 2;
        if (X509_self_signed(cert.get(), 1) != 1) return 3;
        std::cout << std::hex << std::setfill('0') << std::setw(8) << X509_subject_name_hash(cert.get()) << '\n';
        return X509_verify_cert(check.get()) == 1 ? 0 : 1;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 2;
    }
}
