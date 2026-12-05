#pragma once

#if defined(_WIN32) && defined(textedit_lib_EXPORTS)
#define SIMPLEX_TEXTEDIT_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_TEXTEDIT_API __declspec(dllimport)
#else
#define SIMPLEX_TEXTEDIT_API
#endif
