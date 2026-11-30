#pragma once

#if defined(_WIN32) && defined(tools_intrinsic_archive_memory_EXPORTS)
#define SIMPLEX_ARCHIVE_MEMORY_TOOLS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_ARCHIVE_MEMORY_TOOLS_API __declspec(dllimport)
#else
#define SIMPLEX_ARCHIVE_MEMORY_TOOLS_API
#endif
