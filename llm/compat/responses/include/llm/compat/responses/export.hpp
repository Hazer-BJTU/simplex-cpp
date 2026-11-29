#pragma once

#if defined(_WIN32) && defined(llm_responses_EXPORTS)
#define SIMPLEX_RESPONSES_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_RESPONSES_API __declspec(dllimport)
#else
#define SIMPLEX_RESPONSES_API
#endif
