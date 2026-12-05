#pragma once

#if defined(_WIN32) && defined(protocol_lib_EXPORTS)
#define SIMPLEX_PROTOCOL_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_PROTOCOL_API __declspec(dllimport)
#else
#define SIMPLEX_PROTOCOL_API
#endif
