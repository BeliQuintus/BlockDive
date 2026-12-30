#include "pid.hpp"
#include <algorithm>
#include <cmath>

namespace flight {

PIDController::PIDController(double kp, double ki, double kd) {
    this->m_kp = kp;
    this->m_ki = ki;
    this->m_kd = kd;
    this->m_integral = 0.0;
    this->m_prev_error = 0.0;
}

double PIDController::compute(double setpoint, double measured, double dt) {
    double error = setpoint - measured;
    this->m_integral = std::clamp(this->m_integral + error * dt, -10.0, 10.0);
    double derivative = (dt > 0.0) ? (error - this->m_prev_error) / dt : 0.0;
    this->m_prev_error = error;
    double output = this->m_kp * error + this->m_ki * this->m_integral + this->m_kd * derivative;
    return output;
}

void PIDController::reset() {
    this->m_integral = 0.0;
    this->m_prev_error = 0.0;
}

}  // namespace flight
