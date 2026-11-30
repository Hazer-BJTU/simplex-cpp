#pragma once

#if defined(_WIN32) && defined(intercom_exchange_EXPORTS)
#define SIMPLEX_INTERCOM_EXCHANGE_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_INTERCOM_EXCHANGE_API __declspec(dllimport)
#else
#define SIMPLEX_INTERCOM_EXCHANGE_API
#endif
