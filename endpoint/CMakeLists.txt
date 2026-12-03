# endpoint: provider-neutral HTTP/HTTPS and SSE transport only. Protocol
# adapters belong to their model package (the Responses adapter is in llm).
add_library(endpoint_lib INTERFACE)
if(WIN32)
    # GDI's ERROR macro collides with the public SSEHandlerState::ERROR.
    target_compile_definitions(endpoint_lib INTERFACE NOGDI)
    add_library(endpoint_windows_trust STATIC src/windows_trust.cpp)
    target_include_directories(endpoint_windows_trust PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/include")
    target_link_libraries(endpoint_windows_trust PRIVATE openssl_iface textformat_iface)
    target_link_libraries(endpoint_lib INTERFACE endpoint_windows_trust)
endif()

target_include_directories(endpoint_lib INTERFACE
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
)

target_link_libraries(endpoint_lib INTERFACE
    # asio_iface (not raw Boost::headers): endpoint is an Asio consumer, and
    # every consumer in the process must bind the single shared Asio runtime
    # (see utils/asio) — the transport runs inside dlopened provider plugins
    # against host-created io_contexts.
    asio_iface
    openssl_iface
    logging_lib
    simplex_thirdparty_iface
    # The model request interpreter interface consumes the data contract
    # (AgentInputState) and the provider endpoint configuration records.
    dataclass_iface
)

# Keep tests optional under the project-wide BUILD_TESTS switch.
if(BUILD_TESTS)
    add_subdirectory(test)
endif()

# Interactive examples against live HTTPS services. Built unconditionally (a
# single small translation unit); not registered with CTest.
add_subdirectory(example)
