cmake_minimum_required(VERSION 3.20)

# Inspect the import and export tables of the same artifacts used by the
# runtime tests. Match complete names so an import library or a decorated
# symbol cannot satisfy the public factory contract.
function(check_table image table)
    execute_process(COMMAND "${LINKER}" /dump "/${table}" "${image}"
        OUTPUT_VARIABLE output COMMAND_ERROR_IS_FATAL ANY)
    string(REPLACE "\r" "" output "${output}")
    # Debug symbols may add " = <implementation>" after the exported name.
    string(REGEX REPLACE " = [^\n]*" "" output "${output}")
    foreach(name IN LISTS ARGN)
        string(FIND "${output}" " ${name}\n" offset)
        if(offset EQUAL -1)
            message(FATAL_ERROR "${image}: ${table} table is missing ${name}")
        endif()
    endforeach()
endfunction()

function(check_provider plugin adapter)
    get_filename_component(adapter_name "${adapter}" NAME)
    check_table("${plugin}" exports create_llm_plugin create_llm_model simplex_plugin_magic)
    check_table("${plugin}" dependents "${adapter_name}" "${ASIO}")
endfunction()

foreach(plugin IN LISTS CHAT_PLUGINS)
    check_provider("${plugin}" "${CHAT}")
endforeach()
check_provider("${OPENAI}" "${RESPONSES}")
foreach(consumer IN ITEMS "${CHAT}" "${RESPONSES}" "${HOST}")
    check_table("${consumer}" dependents "${ASIO}")
endforeach()
