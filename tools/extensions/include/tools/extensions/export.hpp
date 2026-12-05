#pragma once

#if defined(_WIN32) && defined(tools_extensions_EXPORTS)
#define SIMPLEX_TOOL_EXTENSIONS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_TOOL_EXTENSIONS_API __declspec(dllimport)
#else
#define SIMPLEX_TOOL_EXTENSIONS_API
#endif
