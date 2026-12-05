#pragma once

#if defined(_WIN32) && defined(manager_lib_EXPORTS)
#define SIMPLEX_MANAGER_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_MANAGER_API __declspec(dllimport)
#else
#define SIMPLEX_MANAGER_API
#endif
