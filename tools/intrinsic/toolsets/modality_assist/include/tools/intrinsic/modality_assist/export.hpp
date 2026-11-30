#pragma once

#if defined(_WIN32) && defined(tools_intrinsic_modality_assist_EXPORTS)
#define SIMPLEX_MODALITY_ASSIST_TOOLS_API __declspec(dllexport)
#elif defined(_WIN32)
#define SIMPLEX_MODALITY_ASSIST_TOOLS_API __declspec(dllimport)
#else
#define SIMPLEX_MODALITY_ASSIST_TOOLS_API
#endif
