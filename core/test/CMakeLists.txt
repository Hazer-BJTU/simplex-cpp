add_executable(test_core_archive_retention test_archive_retention.cpp)
target_link_libraries(test_core_archive_retention PRIVATE core_lib persistence_lib textformat_iface Boost::unit_test_framework)
add_test(NAME test_core_archive_retention COMMAND test_core_archive_retention)

set(core_tests confirmation protocol wire_records compact compact_budget auto_compact event_outbox congestion)
if(NOT WIN32)
    list(APPEND core_tests configuration application)
endif()
foreach(name IN LISTS core_tests)
    add_executable(test_core_${name} test_${name}.cpp)
    target_link_libraries(test_core_${name} PRIVATE core_lib Boost::unit_test_framework)
    add_test(NAME test_core_${name} COMMAND test_core_${name})
    set_tests_properties(test_core_${name} PROPERTIES TIMEOUT 30)
endforeach()
# Auto-compact runs over thirty worker lifecycles serially, each with its own
# ten-second watchdog. Allow for their cumulative runtime on hosted runners.
set_tests_properties(test_core_auto_compact PROPERTIES TIMEOUT 120)
# Two persistence fixtures have separate two-minute watchdogs, followed by
# the polling fixture. CTest must allow each scenario to report its own failure.
set_tests_properties(test_core_congestion PROPERTIES TIMEOUT 300)
target_link_libraries(test_core_protocol PRIVATE llm_chat_completions)
target_link_libraries(test_core_compact PRIVATE persistence_lib textformat_iface)
target_link_libraries(test_core_auto_compact PRIVATE persistence_lib)
if(NOT WIN32)
    target_link_libraries(test_core_application PRIVATE fileio_lib persistence_lib)
    set_target_properties(test_core_application PROPERTIES ENABLE_EXPORTS ON)
    add_dependencies(test_core_application llm_deepseek llm_qwen)
endif()

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    # Inject a single snapshot-directory fsync failure after its successful rename.
    target_link_options(test_core_compact PRIVATE "LINKER:--export-dynamic-symbol=fsync")
    # Exercise uncertain optional archive settlement/retention after SQLite COMMIT.
    target_link_options(test_core_auto_compact PRIVATE "LINKER:--export-dynamic-symbol=fsync")
    target_link_libraries(test_core_auto_compact PRIVATE ${CMAKE_DL_LIBS})
    # Export the test executable's resolver override for interposition in Asio.
    # Keeping the fixture in this executable avoids a test-only DT_NEEDED
    # dependency and removes any need for LD_PRELOAD in staged runtime tests.
    add_executable(test_core_dns test_dns.cpp slow_resolver.cpp)
    target_link_options(test_core_dns PRIVATE "LINKER:--export-dynamic-symbol=getaddrinfo")
    target_link_libraries(test_core_dns PRIVATE core_lib ${CMAKE_DL_LIBS} Boost::unit_test_framework)
    add_test(NAME test_core_dns COMMAND test_core_dns)
    set_tests_properties(test_core_dns PROPERTIES TIMEOUT 15)
endif()

add_executable(test_core_sqlite_compact test_sqlite_compact.cpp)
target_link_libraries(test_core_sqlite_compact PRIVATE core_lib persistence_lib Boost::unit_test_framework)
add_test(NAME test_core_sqlite_compact COMMAND test_core_sqlite_compact)
set_tests_properties(test_core_sqlite_compact PROPERTIES TIMEOUT 30)

target_link_libraries(test_core_congestion PRIVATE persistence_lib)

add_executable(test_core_archive_memory test_archive_memory.cpp)
target_link_libraries(test_core_archive_memory PRIVATE core_lib persistence_lib Boost::unit_test_framework)
add_test(NAME test_core_archive_memory COMMAND test_core_archive_memory)
set_tests_properties(test_core_archive_memory PROPERTIES TIMEOUT 60)

if(WIN32)
    return() # windows_native_cli exercises the native entry points and shutdown.
endif()

add_test(NAME core_lifecycle_container
    COMMAND /bin/sh ${PROJECT_SOURCE_DIR}/loop/test/run_example_container_smoke.sh
        ${CMAKE_CURRENT_SOURCE_DIR}/test_lifecycle_container.py $<TARGET_FILE:simplex_worker>)
set_tests_properties(core_lifecycle_container PROPERTIES TIMEOUT 60 SKIP_RETURN_CODE 77)

add_test(NAME core_worker_cli
    COMMAND /bin/sh ${CMAKE_CURRENT_SOURCE_DIR}/run_python_test.sh
        ${CMAKE_CURRENT_SOURCE_DIR}/test_worker_cli.py $<TARGET_FILE:simplex_worker>)
set_tests_properties(core_worker_cli PROPERTIES TIMEOUT 30 SKIP_RETURN_CODE 77)

# Run the same CLI and signal checks through the public command router.
add_test(NAME core_simplex_cli
    COMMAND /bin/sh ${CMAKE_CURRENT_SOURCE_DIR}/run_python_test.sh
        ${CMAKE_CURRENT_SOURCE_DIR}/test_worker_cli.py
        ${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/simplex run)
set_tests_properties(core_simplex_cli PROPERTIES TIMEOUT 30 SKIP_RETURN_CODE 77)

add_test(NAME core_simplex_launcher
    COMMAND /bin/sh ${CMAKE_CURRENT_SOURCE_DIR}/run_python_test.sh
        ${CMAKE_CURRENT_SOURCE_DIR}/test_simplex_launcher.py
        ${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/simplex)
set_tests_properties(core_simplex_launcher PROPERTIES TIMEOUT 30 SKIP_RETURN_CODE 77)

add_test(NAME core_protocol_cli
    COMMAND /bin/sh ${CMAKE_CURRENT_SOURCE_DIR}/run_python_test.sh
        ${CMAKE_CURRENT_SOURCE_DIR}/test_protocol_cli.py $<TARGET_FILE:simplex_worker>)
set_tests_properties(core_protocol_cli PROPERTIES TIMEOUT 60 SKIP_RETURN_CODE 77)
