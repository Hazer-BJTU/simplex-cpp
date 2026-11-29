simplex_add_plugin(llm_openai src/openai_plugin.cpp)
target_link_libraries(llm_openai PRIVATE llm_responses boost_dll_iface)
target_compile_options(llm_openai PRIVATE "${SIMPLEX_DEBUG_COMPILE_OPTIONS}")
set_target_properties(llm_openai PROPERTIES
    PREFIX "lib"
    LIBRARY_OUTPUT_DIRECTORY "${CMAKE_RUNTIME_OUTPUT_DIRECTORY}/plugins/llm")
if(LTO_SUPPORT)
    set_target_properties(llm_openai PROPERTIES
        INTERPROCEDURAL_OPTIMIZATION_RELEASE TRUE
        INTERPROCEDURAL_OPTIMIZATION_RELWITHDEBINFO TRUE)
endif()
