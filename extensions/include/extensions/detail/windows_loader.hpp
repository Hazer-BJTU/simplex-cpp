#pragma once

#include <boost/dll/shared_library.hpp>
#include <filesystem>
#include <memory>

namespace extension::detail {

std::shared_ptr<boost::dll::shared_library> load_windows_plugin(const std::filesystem::path& path);
void pin_windows_plugin(const boost::dll::shared_library& library);

} // namespace extension::detail
