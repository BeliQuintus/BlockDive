#pragma once

namespace flight {

/// Closed-loop PID attitude controller with anti-windup clamping.
class PIDController {
public:
    PIDController(double kp, double ki, double kd);

    /// Compute actuator torque command for the current time step.
    double compute(double setpoint, double measured, double dt = 0.01);

    /// Reset accumulated integral and previous error state.
    void reset();

private:
    double m_kp;
    double m_ki;
    double m_kd;
    double m_integral;
    double m_prev_error;
};

}  // namespace flight
