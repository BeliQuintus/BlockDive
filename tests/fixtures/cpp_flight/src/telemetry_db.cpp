#include "telemetry_db.hpp"
#include <fstream>
#include <iostream>

namespace flight {

TelemetryDB::TelemetryDB(const std::string& path) {
    this->m_path = path;
}

bool TelemetryDB::record_sample(double altitude, double torque) {
    std::ofstream out(this->m_path, std::ios::app);
    if (!out.is_open()) {
        std::cerr << "TelemetryDB open failed" << std::endl;
        return false;
    }
    out << altitude << "," << torque << "\n";
    return true;
}

}  // namespace flight
