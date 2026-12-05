# Deterministic unit tests use loopback sockets only and require no Internet
# access. Boost.Test supplies the executable's test runner.
#
# test_https_stream and test_http_stream deliberately keep exercising the
# DEPRECATED flavour factories (that is what they pin), so their deprecation
# warnings are silenced below.

# The runtime-flavour facade + the scheme-selecting factory behind it.
add_executable(test_connection_stream test_connection_stream.cpp)
target_compile_options(test_connection_stream PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")
target_link_libraries(test_connection_stream PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_connection_stream COMMAND test_connection_stream)

add_executable(test_https_stream test_https_stream.cpp)
target_compile_options(test_https_stream PRIVATE
    "${SIMPLEX_DEBUG_COMPILE_OPTIONS}"
    ${SIMPLEX_NO_DEPRECATION_WARNINGS}
)

target_link_libraries(test_https_stream PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)

add_test(NAME test_https_stream COMMAND test_https_stream)
if(WIN32)
    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    add_executable(windows_tls_probe windows_tls_probe.cpp)
    target_link_libraries(windows_tls_probe PRIVATE endpoint_lib)
    add_test(NAME windows_tls_trust COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/test_windows_tls_trust.py" "$<TARGET_FILE:windows_tls_probe>")
endif()

add_executable(test_http_request_exception test_http_request_exception.cpp)
target_link_libraries(test_http_request_exception PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_http_request_exception COMMAND test_http_request_exception)

add_executable(test_sse_response_handler test_sse_response_handler.cpp)
target_link_libraries(test_sse_response_handler PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_sse_response_handler COMMAND test_sse_response_handler)

# Plain-HTTP flavour of the deprecated connection factory: same loopback-only
# shape as test_https_stream, minus the TLS handshake.
add_executable(test_http_stream test_http_stream.cpp)
target_compile_options(test_http_stream PRIVATE
    "${SIMPLEX_DEBUG_COMPILE_OPTIONS}"
    ${SIMPLEX_NO_DEPRECATION_WARNINGS}
)
target_link_libraries(test_http_stream PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_http_stream COMMAND test_http_stream)

# sse_request over a plain stream against a one-shot loopback SSE server: the
# deterministic (offline, socket-level) half of the sse_request coverage. The
# TLS flavour of the same flow stays in the manual sse_request_e2e executable.
add_executable(test_sse_request test_sse_request.cpp)
target_compile_options(test_sse_request PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")
target_link_libraries(test_sse_request PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_sse_request COMMAND test_sse_request)

# http_request (the bounded single-body counterpart of sse_request): direct
# and AsyncResponseHandler overloads against the same loopback server shape.
add_executable(test_http_request test_http_request.cpp)
target_compile_options(test_http_request PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")
target_link_libraries(test_http_request PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_http_request COMMAND test_http_request)

# complete_once — the whole-exchange convenience: the Connect-stage wrapping
# of connect failures (transport error code kept), the log-only exception
# policy of the spawned producer task, and the inline consumer drain. Same
# one-shot loopback shape; the refused-connect case needs no server at all.
add_executable(test_complete_once test_complete_once.cpp)
target_compile_options(test_complete_once PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")
target_link_libraries(test_complete_once PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_complete_once COMMAND test_complete_once)

# fetch / fetch_once — the bounded single-shot request API (connect+fold via
# endpoint::connect, one whole-body exchange, status check, handler decode)
# and the shared retry_policy both engines inherit. Same one-shot loopback
# shape plus the retry engine over a fixed connection sequence; the
# refused-connect case needs no server at all.
add_executable(test_fetch test_fetch.cpp)
target_compile_options(test_fetch PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")
target_link_libraries(test_fetch PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_fetch COMMAND test_fetch)

# Offline tests for the model request interpreter interface: lenient endpoint
# resolution plus the contract's implementability through a stub.
add_executable(test_model_request test_model_request.cpp)
target_link_libraries(test_model_request PRIVATE
    endpoint_lib
    Boost::unit_test_framework
)
add_test(NAME test_model_request COMMAND test_model_request)

# Manual end-to-end HTTPS check. It is intentionally not registered with CTest
# so ordinary test runs remain deterministic and work offline.
add_executable(https_connectivity_check https_connectivity_check.cpp)
target_link_libraries(https_connectivity_check PRIVATE endpoint_lib)

# End-to-end check for sse_request against a local TLS SSE server. Like the
# connectivity check it is offline (loopback + self-signed cert) but heavier, so
# it is kept out of CTest.
add_executable(sse_request_e2e sse_request_e2e.cpp)
target_link_libraries(sse_request_e2e PRIVATE endpoint_lib)
