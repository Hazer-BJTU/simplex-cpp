#pragma once

#if defined(_WIN32) && defined(io_lib_EXPORTS)
#define SIMPLEX_IO_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_IO_API __declspec(dllimport)
#else
#define SIMPLEX_IO_API
#endif
