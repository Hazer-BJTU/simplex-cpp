#pragma once

#if defined(_WIN32) && defined(loop_extensions_EXPORTS)
#define SIMPLEX_LOOP_EXTENSIONS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_LOOP_EXTENSIONS_API __declspec(dllimport)
#else
#define SIMPLEX_LOOP_EXTENSIONS_API
#endif
