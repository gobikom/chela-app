//! Task ownership under the caller's lifecycle lock. The slots retain ownership
//! evidence after Close until the child is confirmed gone.

const CAPACITY: usize = 2;

/// A single registry's opaque generation; never reuse it across registries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskId(u64);

struct Slot<P, O> {
    id: TaskId,
    phase: Option<P>,
    observation: O,
}

pub struct Admission<P, O> {
    next: u64,
    quitting: bool,
    slots: Vec<Slot<P, O>>,
}

impl<P, O> Default for Admission<P, O> {
    fn default() -> Self {
        Self {
            next: 0,
            quitting: false,
            slots: Vec::new(),
        }
    }
}

impl<P, O> Admission<P, O> {
    /// Schedules preparation and registers the phase before releasing the lifecycle
    /// lock. No readiness, endpoint, or child wait belongs in `prepare`.
    pub fn admit<T, E>(
        &mut self,
        confirmed_gone: impl Fn(&O) -> bool,
        prepare: impl FnOnce() -> Result<(P, O, T), E>,
    ) -> Result<Option<(TaskId, T)>, E> {
        if self.quitting {
            return Ok(None);
        }
        self.slots
            .retain(|slot| slot.phase.is_some() || !confirmed_gone(&slot.observation));
        if self.slots.len() >= CAPACITY {
            return Ok(None);
        }
        let Some(generation) = self.next.checked_add(1) else {
            return Ok(None);
        };
        let (phase, observation, pending) = prepare()?;
        self.next = generation;
        let id = TaskId(generation);
        self.slots.push(Slot {
            id,
            phase: Some(phase),
            observation,
        });
        Ok(Some((id, pending)))
    }

    pub fn phase_mut(&mut self, id: TaskId) -> Option<&mut P> {
        self.phase_slot_mut(id)?.as_mut()
    }

    pub fn phase_slot_mut(&mut self, id: TaskId) -> Option<&mut Option<P>> {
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

    fn admit(tasks: &mut Tasks, phase: u8, gone: &Gone) -> Option<TaskId> {
        tasks
            .admit(|o| o.get(), || Ok::<_, ()>((phase, gone.clone(), ())))
            .unwrap()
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
        assert!(admit(&mut tasks, 3, &Gone::default()).is_none());
        a_gone.set(true);
        let c = admit(&mut tasks, 3, &Gone::default()).unwrap();
        assert_ne!(a, c);
        assert!(tasks.close(a).is_none());
        assert!(tasks.phase_mut(a).is_none());
        assert_eq!(tasks.phase_mut(c).copied(), Some(3));
        assert_eq!(tasks.phase_mut(b).copied(), Some(2));
    }

    #[test]
    fn preparation_error_does_not_publish_a_slot_or_spend_its_generation() {
        let mut tasks = Tasks::default();
        assert_eq!(
            tasks.admit(|o| o.get(), || Err::<(u8, Gone, ()), _>("prepare failed")),
            Err("prepare failed")
        );
        assert!(tasks.slots.is_empty());
        assert_eq!(admit(&mut tasks, 1, &Gone::default()), Some(TaskId(1)));
    }

    #[test]
    fn generation_exhaustion_refuses_without_preparing() {
        let mut tasks = Tasks {
            next: u64::MAX,
            ..Tasks::default()
        };
        assert_eq!(
            tasks.admit(
                |o| o.get(),
                || -> Result<(u8, Gone, ()), ()> { panic!("prepare after generation exhaustion") }
            ),
            Ok(None)
        );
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
            Ok(None)
        );
    }
}
