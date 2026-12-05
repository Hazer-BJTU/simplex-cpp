#include "attachment.hpp"

namespace subprocess {

IoAttachment::IoAttachment(std::unique_ptr<Impl> impl)
    : _impl(std::move(impl))
{
}

IoAttachment::~IoAttachment() = default;
IoAttachment::IoAttachment(IoAttachment&&) noexcept = default;
IoAttachment& IoAttachment::operator=(IoAttachment&&) noexcept = default;

IoAttachment IoAttachment::pipes(
    boost::asio::writable_pipe& input,
    boost::asio::readable_pipe& output,
    boost::asio::readable_pipe& error)
{
    return IoAttachment(std::make_unique<Impl>(&input, &output, &error));
}

} // namespace subprocess
