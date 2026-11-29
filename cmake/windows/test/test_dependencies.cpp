#define BOOST_TEST_MODULE WindowsDependencies
#include <boost/test/unit_test.hpp>

#include <boost/process/pid.hpp>
#include <boost/program_options/options_description.hpp>
#include <boost/version.hpp>
#include <nlohmann/json-schema.hpp>
#include <openssl/ssl.h>

#include <memory>

BOOST_AUTO_TEST_CASE(native_dependencies_load_together) {
    BOOST_TEST(BOOST_VERSION == 109100);
    boost::program_options::options_description options("Options");
    options.add_options()("help", "Show help");
    BOOST_TEST(options.options().size() == 1u);
    BOOST_TEST(boost::process::v2::current_pid() != 0u);

    BOOST_TEST(OPENSSL_version_major() == 3u);
    std::unique_ptr<SSL_CTX, decltype(&SSL_CTX_free)> tls(SSL_CTX_new(TLS_method()), &SSL_CTX_free);
    BOOST_REQUIRE(tls.get() != nullptr);

    nlohmann::json_schema::json_validator validator;
    validator.set_root_schema(nlohmann::json{{"type", "integer"}});
    BOOST_CHECK_NO_THROW(validator.validate(42));
    BOOST_CHECK_THROW(validator.validate("42"), std::exception);
}
