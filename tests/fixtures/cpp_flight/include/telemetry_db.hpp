#pragma once
#include <string>

namespace flight {

/// Persistent flight telemetry database sink.
class TelemetryDB {
public:
    explicit TelemetryDB(const std::string& path);

    /// Append a single flight frame sample to storage.
    bool record_sample(double altitude, double torque);

private:
    std::string m_path;
};

}  // namespace flight
