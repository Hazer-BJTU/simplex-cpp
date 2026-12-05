#pragma once

#if defined(_WIN32) && defined(protocol_manifest_lib_EXPORTS)
#define SIMPLEX_MANIFEST_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_MANIFEST_API __declspec(dllimport)
#else
#define SIMPLEX_MANIFEST_API
#endif
