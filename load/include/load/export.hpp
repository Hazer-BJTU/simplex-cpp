#pragma once

#if defined(_WIN32) && defined(load_persistence_EXPORTS)
#define SIMPLEX_LOAD_PERSISTENCE_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_LOAD_PERSISTENCE_API __declspec(dllimport)
#else
#define SIMPLEX_LOAD_PERSISTENCE_API
#endif
