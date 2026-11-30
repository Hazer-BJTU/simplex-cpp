# Toolset-local tests for the process family. Three translation units, all
# driving real (but harmless) children — echo / cat / sleep / true / seq / sh,
# the same coreutils process/'s own suite uses:
#
#   test_session_store  the session table on its own: id minting (monotonic,
#                       never reused), the delta/full read distinction and its
#                       per-stream cursors, the difference between a finished
#                       child and a finished capture, the deadline override,
#                       the session cap, waiting for any of a set with and
#                       without a deadline,
#                       the refusal to release a live child, bulk signalling,
#                       shutdown, and the destructor's last-resort tail
#                       (on one worker thread and on three).
#   test_tools          the five tools through the ToolSet and through a
#                       ToolRegistry batch: each tool's happy path, the
#                       ArgumentParse failure for every malformed argument, the
#                       Invoke failure for a session that is gone, the
#                       type/security each tool declares for a given settled
#                       call (asserted AFTER settling, so a write_attributes
#                       that never ran cannot pass), the defaults materialized
#                       into the settled query, the refusal of an unconfirmed
#                       state change, and one end-to-end turn
#                       (spawn -> send -> poll -> read).
#                       It also owns the DECLARATION cross-check: for each of
#                       the five tools it loads schemas/<tool>.yaml, asserts the
#                       catalogue entry is that document verbatim, and asks the
#                       implementation the same questions the document answers
#                       — every property validated with the declared kind, the
#                       default contract held in BOTH directions (every declared
#                       default the value really settled on every call the
#                       declaration allows, with run_command's hidden runtime
#                       tty default checked separately; dropped declared
#                       defaults fail too),
#                       every value clause probed from BOTH sides (each enum
#                       member accepted and one outside refused, `minimum`
#                       accepted and `minimum - 1` refused,
#                       a string of exactly `minLength` accepted and a shorter
#                       one refused, an element of the declared type accepted
#                       and one of another refused), each `anyOf` alternative a
#                       call the tool accepts, the required-only call refused
#                       whenever the file states a cross-property rule, the
#                       declared `required` really required, and the
#                       type/security pair restated in the file (which the
#                       loader deliberately ignores) the pair the tool declares.
#                       The one argument rule the vocabulary cannot express
#                       (`environment` entries are "KEY=VALUE") is pinned as an
#                       unstated rule instead of passing over it. The suite also
#                       builds the set over a package missing one declaration,
#                       and over one carrying none, to assert what a degraded
#                       capability group reports.
#   test_registry_e2e   the composition the agent loop actually uses:
#                       ToolRegistry + ProcessToolSet + ProcessSessionStore +
#                       its own bus + real children, on a context with SEVERAL
#                       worker threads, with every call going through
#                       ToolRegistry::execute — mixed batches (serial first,
#                       then the parallel ones), the settled query and the
#                       confirmation question asserted at the registry
#                       boundary, the scheduling rules measured with a
#                       recording probe tool, and a repeated turn that gives an
#                       ordering regression somewhere to show up.
#
# test_tools and test_registry_e2e read a tool result back with
# result_text.hpp, a test-only reader for the result format
# (tools/intrinsic/tool_result.hpp): the fields as a case asks for them and the
# text blocks as the model received them, grouped by record. Nothing in the
# package parses a result — the format is written for a reader, and the tests
# are the one place that needs to ask it precise questions.
#
# All three link the toolset, which carries the async event bus transitively
# through tools_intrinsic -> tools_iface: the RequireConfirm tools need a
# confirmation handler, and both tool suites subscribe one on a bus THEY own
# rather than the process-wide default_async_bus(), so the tests leave no global
# subscription behind for another suite to inherit.
#
# test_tools additionally links yamlconfig_iface, because the cross-check above
# reads the declaration FILES as documents — the `type`/`security` keys the
# loader does not load are exactly what it has to compare against what the tools
# declare, and reading them the way the loader reads them is the point.
#
# The store's coroutines and the registry's parallel branches use Asio's
# concurrent primitives.
function(intrinsic_process_add_test name)
    add_executable(${name} ${name}.cpp)
    target_compile_options(${name} PRIVATE
        ${SIMPLEX_PTHREAD_COMPILE_OPTION}
        "${SIMPLEX_DEBUG_COMPILE_OPTIONS}"
    )
    target_link_libraries(${name} PRIVATE
        tools_intrinsic_process
        Boost::unit_test_framework
    )
    add_test(NAME ${name} COMMAND ${name})
    # Real children, real timers: a wedged case must fail rather than hang the
    # whole suite.
    set_tests_properties(${name} PROPERTIES TIMEOUT 180)
endfunction()

if(WIN32)
    intrinsic_process_add_test(test_windows_process_tools)
    target_compile_definitions(test_windows_process_tools PRIVATE
        WINDOWS_TERMINAL_CHILD="$<TARGET_FILE:windows_terminal_child>")
    add_dependencies(test_windows_process_tools windows_terminal_child)
    return()
endif()

intrinsic_process_add_test(test_command_policy)
set_tests_properties(test_command_policy PROPERTIES TIMEOUT 15)

intrinsic_process_add_test(test_session_store)
intrinsic_process_add_test(test_tools)
intrinsic_process_add_test(test_registry_e2e)

target_link_libraries(test_tools PRIVATE yamlconfig_iface)

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    intrinsic_process_add_test(test_shutdown_failures)
    target_link_libraries(test_shutdown_failures PRIVATE ${CMAKE_DL_LIBS})
    target_link_options(test_shutdown_failures PRIVATE
        "LINKER:--export-dynamic-symbol=waitpid"
        "LINKER:--export-dynamic-symbol=kill"
        "LINKER:--export-dynamic-symbol=_ZN10process_io15AnonymousPipeIo5startEv"
        "LINKER:--export-dynamic-symbol=_ZN5tools9intrinsic19ProcessSessionStore15publish_sessionESt10shared_ptrINS1_7SessionEE")
    set_tests_properties(test_shutdown_failures PROPERTIES TIMEOUT 15)
endif()

if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_compile_definitions(test_tools PRIVATE
        PROCESS_PTY_CHILD="$<TARGET_FILE:process_pty_child>")
    add_dependencies(test_tools process_pty_child)
endif()
