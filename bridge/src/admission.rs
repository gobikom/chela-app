//! Task ownership under the caller's lifecycle lock. The slots retain ownership
//! evidence after Close until the child is confirmed gone.

use std::sync::atomic::{AtomicU64, Ordering};

const CAPACITY: usize = 2;
static LAST_GENERATION: AtomicU64 = AtomicU64::new(0);

/// An opaque generation unique within this process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskId(u64);

impl TaskId {
    pub fn value(self) -> u64 {
        self.0
    }
}

/// Latest two distinct accepted startup failures, oldest first. Slot reuse
/// does not clear the history, and a third failure supersedes the oldest.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum StartupFailures<T> {
    #[default]
    None,
    One(T),
    Two([T; 2]),
}

impl<T: Copy + PartialEq> StartupFailures<T> {
    pub fn record(&mut self, id: T) {
        *self = match *self {
            Self::None => Self::One(id),
            Self::One(previous) if id != previous => Self::Two([previous, id]),
            Self::Two([first, second]) if id != first && id != second => Self::Two([second, id]),
            history => history,
        };
    }
}

/// Why admission did not publish a slot.
#[derive(Debug, PartialEq, Eq)]
pub enum AdmissionError<E> {
    Quitting,
    AtCapacity,
    GenerationExhausted,
    Prepare(E),
}

struct Slot<P, O> {
    id: TaskId,
    phase: Option<P>,
    observation: O,
}

pub struct Admission<P, O> {
    quitting: bool,
    slots: Vec<Slot<P, O>>,
}

impl<P, O> Default for Admission<P, O> {
    fn default() -> Self {
        Self {
            quitting: false,
            slots: Vec::new(),
        }
    }
}

impl<P, O> Admission<P, O> {
    /// Read-only slot views, including detached generations awaiting confirmation.
    pub fn records(&self) -> impl Iterator<Item = (TaskId, Option<&P>, &O)> {
        self.slots
            .iter()
            .map(|slot| (slot.id, slot.phase.as_ref(), &slot.observation))
    }

    /// Schedules preparation and registers the phase before releasing the lifecycle
    /// lock. No readiness, endpoint, or child wait belongs in `prepare`. If preparation
    /// fails, it must leave no live child or outstanding work that could still spawn one.
    pub fn admit<T, E>(
        &mut self,
        confirmed_gone: impl Fn(&O) -> bool,
        prepare: impl FnOnce() -> Result<(P, O, T), E>,
    ) -> Result<(TaskId, T), AdmissionError<E>> {
        self.admit_with_counter(&LAST_GENERATION, confirmed_gone, prepare)
    }

    fn admit_with_counter<T, E>(
        &mut self,
        counter: &AtomicU64,
        confirmed_gone: impl Fn(&O) -> bool,
        prepare: impl FnOnce() -> Result<(P, O, T), E>,
    ) -> Result<(TaskId, T), AdmissionError<E>> {
        if self.quitting {
            return Err(AdmissionError::Quitting);
        }
        self.slots
            .retain(|slot| slot.phase.is_some() || !confirmed_gone(&slot.observation));
        if self.slots.len() >= CAPACITY {
            return Err(AdmissionError::AtCapacity);
        }
        // This counter only assigns IDs; the caller's lock publishes lifecycle state.
        let mut previous = counter.load(Ordering::Relaxed);
        let id = loop {
            let next = previous
                .checked_add(1)
                .ok_or(AdmissionError::GenerationExhausted)?;
            match counter.compare_exchange_weak(
                previous,
                next,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break TaskId(next),
                Err(actual) => previous = actual,
            }
        };
        let (phase, observation, pending) = prepare().map_err(AdmissionError::Prepare)?;
        self.slots.push(Slot {
            id,
            phase: Some(phase),
            observation,
        });
        Ok((id, pending))
    }

    pub fn phase_mut(&mut self, id: TaskId) -> Option<&mut P> {
        self.phase_slot_mut(id)?.as_mut()
    }

    /// Transforms an owned phase only while the generation is live. Returning no
    /// phase detaches it permanently while retaining its observation.
    pub fn transition<T>(
        &mut self,
        id: TaskId,
        change: impl FnOnce(P) -> (Option<P>, T),
    ) -> Option<T> {
        let slot = self.phase_slot_mut(id)?;
        let (next, result) = change(slot.take()?);
        *slot = next;
        Some(result)
    }

    fn phase_slot_mut(&mut self, id: TaskId) -> Option<&mut Option<P>> {
        Some(&mut self.slots.iter_mut().find(|slot| slot.id == id)?.phase)
    }

    pub fn close(&mut self, id: TaskId) -> Option<P> {
        self.phase_slot_mut(id)?.take()
    }

    pub fn quit(&mut self) -> Vec<P> {
        self.quitting = true;
        self.slots
            .iter_mut()
            .filter_map(|slot| slot.phase.take())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::Cell, rc::Rc};

    type Gone = Rc<Cell<bool>>;
    type Tasks = Admission<u8, Gone>;

    fn admit(tasks: &mut Tasks, phase: u8, gone: &Gone) -> Result<TaskId, AdmissionError<()>> {
        tasks
            .admit(|o| o.get(), || Ok::<_, ()>((phase, gone.clone(), ())))
            .map(|(id, ())| id)
    }

    #[test]
    fn closing_retires_capacity_only_after_confirmation_and_fences_old_callbacks() {
        let mut tasks = Tasks::default();
        let a_gone = Gone::default();
        let b_gone = Gone::default();
        let a = admit(&mut tasks, 1, &a_gone).unwrap();
        let b = admit(&mut tasks, 2, &b_gone).unwrap();
        assert_eq!(tasks.close(a), Some(1));
        assert!(tasks.phase_mut(a).is_none());
        assert_eq!(
            admit(&mut tasks, 3, &Gone::default()),
            Err(AdmissionError::AtCapacity)
        );
        a_gone.set(true);
        let c = admit(&mut tasks, 3, &Gone::default()).unwrap();
        assert_ne!(a, c);
        assert!(tasks.close(a).is_none());
        assert!(tasks.phase_mut(a).is_none());
        assert_eq!(tasks.phase_mut(c).copied(), Some(3));
        assert_eq!(tasks.phase_mut(b).copied(), Some(2));
    }

    #[test]
    fn detached_generations_reject_late_phase_updates() {
        let mut tasks = Tasks::default();
        let a = admit(&mut tasks, 1, &Gone::default()).unwrap();
        let b = admit(&mut tasks, 2, &Gone::default()).unwrap();
        assert_eq!(tasks.close(a), Some(1));
        assert!(
            tasks
                .transition(a, |_| -> (Option<u8>, ()) {
                    panic!("Close exposed a tombstone")
                })
                .is_none()
        );
        assert_eq!(
            tasks.transition(b, |phase| (Some(phase + 1), phase)),
            Some(2)
        );
        assert_eq!(tasks.quit(), vec![3]);
        assert!(
            tasks
                .transition(b, |_| -> (Option<u8>, ()) {
                    panic!("Quit exposed a tombstone")
                })
                .is_none()
        );
        assert!(tasks.quit().is_empty());
    }

    #[test]
    fn foreign_generation_cannot_touch_live_or_retained_slots() {
        let mut first = Tasks::default();
        let mut second = Tasks::default();
        let local = admit(&mut first, 1, &Gone::default()).unwrap();
        let foreign = admit(&mut second, 2, &Gone::default()).unwrap();
        assert!(
            first.phase_mut(foreign).is_none(),
            "foreign ID resolved locally"
        );
        assert!(first.close(foreign).is_none());
        assert_eq!(first.close(local), Some(1));
        assert!(first.phase_mut(foreign).is_none());
        assert!(first.close(foreign).is_none());
        assert_eq!(second.phase_mut(foreign).copied(), Some(2));
    }

    #[test]
    fn refusals_are_distinct_and_ordered() {
        let mut tasks = Tasks::default();
        let a = admit(&mut tasks, 1, &Gone::default()).unwrap();
        admit(&mut tasks, 2, &Gone::default()).unwrap();
        assert_eq!(tasks.close(a), Some(1));
        let exhausted = AtomicU64::new(u64::MAX);
        let prepare = || -> Result<(u8, Gone, ()), ()> { panic!("prepared after refusal") };
        let full = tasks.admit_with_counter(&exhausted, |o| o.get(), prepare);
        tasks.quit();
        let quit = tasks.admit_with_counter(&exhausted, |_| panic!("observed after Quit"), prepare);
        assert_eq!(full, Err(AdmissionError::AtCapacity));
        assert_eq!(quit, Err(AdmissionError::Quitting));
    }

    #[test]
    fn preparation_error_does_not_publish_a_slot() {
        let mut tasks = Tasks::default();
        assert_eq!(
            tasks.admit(|o| o.get(), || Err::<(u8, Gone, ()), _>("prepare failed")),
            Err(AdmissionError::Prepare("prepare failed"))
        );
        assert!(tasks.slots.is_empty());
        assert!(admit(&mut tasks, 1, &Gone::default()).is_ok());
    }

    #[test]
    fn generation_exhaustion_refuses_without_preparing() {
        let mut tasks = Tasks::default();
        let counter = AtomicU64::new(u64::MAX - 1);
        assert_eq!(
            tasks.admit_with_counter(
                &counter,
                |o| o.get(),
                || Ok::<_, ()>((1, Gone::default(), ()))
            ),
            Ok((TaskId(u64::MAX), ()))
        );
        for _ in 0..2 {
            assert_eq!(
                tasks.admit_with_counter(
                    &counter,
                    |o| o.get(),
                    || -> Result<(u8, Gone, ()), ()> {
                        panic!("prepare after generation exhaustion")
                    }
                ),
                Err(AdmissionError::GenerationExhausted)
            );
            assert_eq!(counter.load(Ordering::Relaxed), u64::MAX);
        }
    }

    #[test]
    fn quit_drains_each_admitted_phase_once_and_prevents_future_preparation() {
        let mut tasks = Tasks::default();
        let a_gone = Gone::default();
        let b_gone = Gone::default();
        let a = admit(&mut tasks, 1, &a_gone).unwrap();
        let b = admit(&mut tasks, 2, &b_gone).unwrap();
        assert_eq!(tasks.quit(), vec![1, 2]);
        assert!(tasks.quit().is_empty());
        assert!(tasks.phase_mut(b).is_none());
        assert!(tasks.close(a).is_none());
        a_gone.set(true);
        b_gone.set(true);
        assert_eq!(
            tasks.admit(
                |o| o.get(),
                || -> Result<(u8, Gone, ()), ()> { panic!("prepare after Quit") }
            ),
            Err(AdmissionError::Quitting)
        );
    }
}
