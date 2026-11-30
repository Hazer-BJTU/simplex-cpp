#pragma once

#if defined(_WIN32) && defined(persistence_lib_EXPORTS)
#define SIMPLEX_PERSISTENCE_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_PERSISTENCE_API __declspec(dllimport)
#else
#define SIMPLEX_PERSISTENCE_API
#endif
