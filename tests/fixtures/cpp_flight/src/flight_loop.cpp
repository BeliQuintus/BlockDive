#include "pid.hpp"
#include "telemetry_db.hpp"
#include <iostream>

namespace flight {

/// Run a single real-time flight control tick.
double run_tick(PIDController& pid, TelemetryDB& db, double target_alt, double current_alt) {
    double torque = pid.compute(target_alt, current_alt, 0.01);
    // Intentional architecture guardrail violation: real-time loop directly calls DB
    db.record_sample(current_alt, torque);
    std::cout << "torque=" << torque << std::endl;
    return torque;
}

}  // namespace flight

int main() {
    flight::PIDController pid(1.2, 0.05, 0.3);
    flight::TelemetryDB db("flight.log");
    double cmd = flight::run_tick(pid, db, 120.0, 118.4);
    if (cmd < 0.0) {
        pid.reset();
    }
    return 0;
}
