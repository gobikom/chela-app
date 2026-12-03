//! Pure, single-owner lifecycle contract for a future reusable desktop launch.
//! No I/O or waits: the caller performs shutdown outside the model and acknowledges it
//! only after disposal completes. Attempts and tickets belong to this model instance.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Attempt(u64);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum StartError {
    Busy,
    Exiting,
    Exhausted,
}

#[must_use = "acknowledge this ticket only after shutdown finishes"]
pub(super) struct StopTicket(Attempt);

#[must_use = "shut down the value and acknowledge its ticket"]
pub(super) struct Stop<R> {
    value: R,
    ticket: StopTicket,
}

impl<R> Stop<R> {
    #[must_use = "dispose of the value and retain its acknowledgement ticket"]
    pub(super) fn into_parts(self) -> (R, StopTicket) {
        (self.value, self.ticket)
    }
}

#[must_use = "a returned bridge must be disposed of"]
pub(super) enum Publish<R> {
    Accepted,
    /// A cancelled current attempt produced a bridge; await its disposal before draining.
    Stop(Stop<R>),
    /// Stale or duplicate completion; dispose of this value without acknowledging a stop.
    Dispose(R),
}

enum Phase<R> {
    Idle,
    Starting(Attempt),
    Cancelled(Attempt),
    Running(Attempt, R),
    Stopping(Attempt),
}

pub(super) struct Cycle<R> {
    phase: Phase<R>,
    // Never reset or wrap. Exit is also sticky while a start or stop drains.
    last: u64,
    exiting: bool,
}

impl<R> Default for Cycle<R> {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            last: 0,
            exiting: false,
        }
    }
}

impl<R> Cycle<R> {
    pub(super) fn start(&mut self) -> Result<Attempt, StartError> {
        if self.exiting {
            return Err(StartError::Exiting);
        }
        if !matches!(self.phase, Phase::Idle) {
            return Err(StartError::Busy);
        }
        self.last = self.last.checked_add(1).ok_or(StartError::Exhausted)?;
        let attempt = Attempt(self.last);
        self.phase = Phase::Starting(attempt);
        Ok(attempt)
    }

    pub(super) fn start_failed(&mut self, attempt: Attempt) -> bool {
        if matches!(self.phase, Phase::Starting(id) | Phase::Cancelled(id) if id == attempt) {
            self.phase = Phase::Idle;
            true
        } else {
            false
        }
    }

    pub(super) fn publish(&mut self, attempt: Attempt, value: R) -> Publish<R> {
        match self.phase {
            Phase::Starting(id) if id == attempt => {
                self.phase = Phase::Running(attempt, value);
                Publish::Accepted
            }
            Phase::Cancelled(id) if id == attempt => {
                self.phase = Phase::Stopping(attempt);
                Publish::Stop(Stop {
                    value,
                    ticket: StopTicket(attempt),
                })
            }
            _ => Publish::Dispose(value),
        }
    }

    /// Close only the matching launch; stale window-close notifications do nothing.
    #[must_use = "handle the returned shutdown work if present"]
    pub(super) fn close(&mut self, attempt: Attempt) -> Option<Stop<R>> {
        match self.phase {
            Phase::Starting(id) if id == attempt => self.phase = Phase::Cancelled(id),
            Phase::Running(id, _) if id == attempt => {
                let Phase::Running(_, value) =
                    std::mem::replace(&mut self.phase, Phase::Stopping(attempt))
                else {
                    unreachable!();
                };
                return Some(Stop {
                    value,
                    ticket: StopTicket(attempt),
                });
            }
            _ => {}
        }
        None
    }

    pub(super) fn stopped(&mut self, ticket: StopTicket) -> bool {
        if matches!(self.phase, Phase::Stopping(id) if id == ticket.0) {
            self.phase = Phase::Idle;
            true
        } else {
            false
        }
    }

    /// Block all future starts immediately, but retain pending work until acknowledged.
    #[must_use = "handle the returned shutdown work if present"]
    pub(super) fn exit(&mut self) -> Option<Stop<R>> {
        self.exiting = true;
        match self.phase {
            Phase::Starting(id) | Phase::Running(id, _) => self.close(id),
            _ => None,
        }
    }

    pub(super) fn is_exited(&self) -> bool {
        self.exiting && matches!(self.phase, Phase::Idle)
    }
}

#[cfg(test)]
mod tests;
