#pragma once

#if defined(_WIN32) && defined(eventbus_lib_EXPORTS)
#define SIMPLEX_EVENTBUS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_EVENTBUS_API __declspec(dllimport)
#else
#define SIMPLEX_EVENTBUS_API
#endif
