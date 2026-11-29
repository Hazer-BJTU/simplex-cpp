#pragma once

#if defined(_WIN32) && defined(llm_chat_completions_EXPORTS)
#define SIMPLEX_CHAT_COMPLETIONS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_CHAT_COMPLETIONS_API __declspec(dllimport)
#else
#define SIMPLEX_CHAT_COMPLETIONS_API
#endif
