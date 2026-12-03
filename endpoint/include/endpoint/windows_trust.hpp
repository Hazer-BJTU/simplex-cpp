#pragma once

#include <openssl/types.h>

namespace endpoint::detail {
void configure_windows_trust(SSL_CTX* context);
}
