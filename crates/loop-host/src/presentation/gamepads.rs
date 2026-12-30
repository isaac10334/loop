//! The UI thread owns the WinRT objects. Neither a collection index nor a
//! hardware identifier is an application identity.
use crate::runtime::pads::{MAX_DEVICES as LIMIT, Queue, Raw};
use anyhow::{Context, Result};
use std::{
    marker::PhantomData,
    rc::Rc,
    sync::{Arc, Mutex},
};
use windows::{
    Foundation::EventHandler,
    Gaming::Input::Gamepad,
    Win32::System::WinRT::{RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize},
};

// Balance even a successful second initialization of winit's STA. Keep this
// guard thread-bound and drop it after all of the WinRT references.
struct Apartment(PhantomData<Rc<()>>);

impl Drop for Apartment {
    fn drop(&mut self) {
        // SAFETY: created only after RoInitialize succeeds on this thread.
        unsafe { RoUninitialize() };
    }
}

#[derive(Default)]
struct Removals {
    devices: Vec<Gamepad>,
    overflow: bool,
}

pub(super) struct Gamepads {
    subscription: i64,
    removed: Arc<Mutex<Removals>>,
    active: Vec<(Gamepad, u64)>,
    next: u64,
    _apartment: Apartment,
}

impl Gamepads {
    pub(super) fn new() -> Result<Self> {
        // SAFETY: request the UI thread's existing apartment model. A
        // conflicting apartment fails closed without an uninitialize call.
        unsafe { RoInitialize(RO_INIT_SINGLETHREADED) }?;
        let apartment = Apartment(PhantomData);
        let removed = Arc::new(Mutex::new(Removals::default()));
        let pending = Arc::downgrade(&removed);
        // A pad can disappear and return between two enumerations. The
        // callback records a discontinuity even if Windows reuses the object.
        let subscription =
            Gamepad::GamepadRemoved(&EventHandler::<Gamepad>::new(move |_, pad| {
                if let Some(inbox) = pending.upgrade() {
                    let mut batch = inbox.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(device) = pad.as_ref().filter(|_| batch.devices.len() < LIMIT) {
                        batch.devices.push(device.clone());
                    } else {
                        batch.overflow = true;
                    }
                }
                Ok(())
            }))?;
        Ok(Self {
            subscription,
            removed,
            active: Vec::with_capacity(LIMIT),
            next: 0,
            _apartment: apartment,
        })
    }

    pub(super) fn poll(&mut self, queue: &mut Queue) -> Result<()> {
        let pads = Gamepad::Gamepads()?;
        let count = pads.Size()?;
        if count > LIMIT as u32 {
            queue.overflow();
        }
        // Retain existing devices even when an extra pad changes enumeration
        // order. Release missing devices before admitting replacements.
        let mut index = 0;
        while index < self.active.len() {
            if pads.IndexOf(&self.active[index].0, &mut 0)? {
                index += 1;
            } else {
                queue.remove(self.active.remove(index).1);
            }
        }
        for i in 0..count.min(LIMIT as u32) {
            if self.active.len() == LIMIT {
                break;
            }
            let device = pads.GetAt(i)?;
            if !self.active.iter().any(|(pad, _)| *pad == device) {
                self.next = self
                    .next
                    .checked_add(1)
                    .context("gamepad identity exhausted")?;
                self.active.push((device, self.next));
            }
        }

        // A removal during sampling wins over the reading. Never hold the
        // callback lock across WinRT calls or COM identity comparisons.
        let readings: [_; LIMIT] =
            std::array::from_fn(|i| self.active.get(i).map(|(pad, _)| pad.GetCurrentReading()));
        let removed = std::mem::take(&mut *self.removed.lock().unwrap_or_else(|e| e.into_inner()));
        if removed.overflow {
            queue.overflow();
        }
        let mut i = 0;
        for reading in readings.into_iter().flatten() {
            let (pad, key) = &self.active[i];
            if removed.overflow || removed.devices.contains(pad) {
                queue.remove(*key);
                self.active.remove(i);
                continue;
            }
            let state = reading?;
            queue.update(
                *key,
                Raw {
                    buttons: state.Buttons.0,
                    axes: [
                        state.LeftThumbstickX,
                        state.LeftThumbstickY,
                        state.RightThumbstickX,
                        state.RightThumbstickY,
                        state.LeftTrigger,
                        state.RightTrigger,
                    ],
                },
            );
            i += 1;
        }
        Ok(())
    }
}

impl Drop for Gamepads {
    fn drop(&mut self) {
        // In-flight callbacks only hold a weak reference to the private inbox.
        let _ = Gamepad::RemoveGamepadRemoved(self.subscription);
    }
}

#[test]
#[ignore = "requires a Windows Gaming Input provider"]
fn gamepad_subscription_can_be_reopened() -> Result<()> {
    let mut queue = Queue::default();
    for _ in 0..2 {
        let mut source = Gamepads::new()?;
        source.poll(&mut queue)?;
        assert!(queue.sample().devices.len() <= LIMIT);
        drop(source);
        queue.reset();
    }
    Ok(())
}
