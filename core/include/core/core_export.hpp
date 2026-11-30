#pragma once

#if defined(_WIN32) && defined(core_lib_EXPORTS)
#define SIMPLEX_CORE_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_CORE_API __declspec(dllimport)
#else
#define SIMPLEX_CORE_API
#endif
