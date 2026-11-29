#pragma once

#if defined(_WIN32) && defined(fileio_lib_EXPORTS)
#define SIMPLEX_FILEIO_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_FILEIO_API __declspec(dllimport)
#else
#define SIMPLEX_FILEIO_API
#endif
