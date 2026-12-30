use super::pages::{Page, Scene, program};
use anyhow::{Result, ensure};
use loop_host::runtime::graphics::{Budget, Command, Session};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};

const START: Scene = Scene {
    revision: 0,
    pages: [Page(4, 0), Page(8, 20), Page(16, 40), Page(32, 60)],
};

pub(super) fn limits(indirect: bool) -> Budget {
    Budget {
        allow_indirect: indirect,
        max_resident_bytes: 82000,
        max_commands: 12,
        max_write_bytes: if indirect { 64 } else { 65536 },
        max_copy_bytes: 0,
        max_vertices: 24576,
        max_workgroups: 64,
        max_in_flight: 3,
    }
}

fn frame(session: &mut Session, build: impl FnOnce() -> Result<Vec<Command>>) -> Result<()> {
    let before = session.stats();
    let start = Instant::now();
    let commands = build()?;
    let generated = start.elapsed();
    session.submit(&commands)?;
    let submitted = start.elapsed();
    let after = session.stats();
    ensure!(before.readback_bytes == after.readback_bytes && after.copy_bytes == 0);
    println!(
        "  commands={} upload={} B build={generated:?} build+submit={submitted:?}",
        commands.len(),
        after.write_bytes - before.write_bytes
    );
    Ok(())
}

fn check_summary(session: &mut Session, scene: Scene) -> Result<()> {
    check_bytes(session, 2, &scene.summary())
}

pub(super) fn check_bytes(session: &mut Session, buffer: u32, expected: &[u8]) -> Result<()> {
    let before = session.stats();
    let size = expected.len() as u64;
    session.request_summary(buffer, 0, size)?;
    ensure!(session.request_summary(buffer, 0, size).is_err());
    let start = Instant::now();
    loop {
        if let Some(bytes) = session.poll_summary()? {
            ensure!(
                bytes == expected,
                "buffer {buffer}: {bytes:?} != {expected:?}"
            );
            break;
        }
        ensure!(start.elapsed() < Duration::from_secs(5), "summary timeout");
        std::thread::yield_now();
    }
    ensure!(session.stats().readback_bytes - before.readback_bytes == size);
    Ok(())
}

pub(super) fn available(flags: wgpu::DownlevelFlags, budget: Budget) -> bool {
    use wgpu::DownlevelFlags as Flags;
    budget.allow_indirect
        && flags
            .contains(Flags::COMPUTE_SHADERS | Flags::INDIRECT_EXECUTION | Flags::VERTEX_STORAGE)
}

pub fn run() -> Result<()> {
    let budget = limits(true);
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    let flags = adapter.get_downlevel_capabilities().flags;
    ensure!(
        available(flags, budget),
        "compute, indirect and vertex storage required for paired proof"
    );
    ensure!(!available(flags, limits(false)));
    let (device, queue) = pollster::block_on(adapter.request_device(&Default::default()))?;
    let (tx, rx) = mpsc::channel();
    device.set_device_lost_callback(move |reason, _| {
        let _ = tx.send(reason);
    });
    let mut gpu = Session::from_device(&program(true)?, budget, device.clone(), queue)?;
    let mut fallback = Session::new(&program(false)?, limits(false))?;
    println!(
        "indirect={} resident={} B, direct={} resident={} B",
        gpu.adapter(),
        gpu.stats().resident_bytes,
        fallback.adapter(),
        fallback.stats().resident_bytes
    );
    ensure!(gpu.request_summary(1, 0, 16).is_err());
    ensure!(gpu.request_summary(2, 0, 65540).is_err());
    // The arguments buffer cannot drive the same dispatch that writes it.
    let hazard = Command::DispatchIndirect {
        pipeline: 0,
        buffer: 2,
        offset: 0,
    };
    let denial = gpu.submit(&[hazard]).unwrap_err();
    ensure!(format!("{denial:#}").contains("aliases"), "{denial:#}");
    ensure!(
        gpu.submit(&[Command::Dispatch {
            pipeline: 0,
            groups: [65, 1, 1]
        }])
        .is_err()
    );
    ensure!(gpu.stats().submissions == 0);

    let edited = START.edit(0, &[(1, Page(32, 251))])?;
    let shrunk = edited.edit(1, &[(1, Page(2, 7))])?;
    let mut resident = None;
    let mut last = vec![];
    for (scene, bytes) in [(START, 64), (edited, 16), (edited, 0), (shrunk, 16)] {
        println!("revision {} indirect then direct", scene.revision);
        let before = gpu.stats();
        frame(&mut gpu, || scene.indirect(resident, budget))?;
        ensure!(gpu.stats().write_bytes - before.write_bytes == bytes);
        resident = Some(scene);
        frame(&mut fallback, || scene.direct())?;
        check_summary(&mut gpu, scene)?;
        let pixels = gpu.read_rgba8()?;
        ensure!(pixels == fallback.read_rgba8()?, "fallback mismatch");
        for (i, rgba) in pixels.as_chunks::<4>().0.iter().enumerate() {
            let page = i % 128 / 32;
            ensure!(rgba[0] == 32 + 48 * page as u8 && rgba[3] == 255);
            if !last.is_empty() && page != 1 {
                ensure!(rgba == &last[i * 4..i * 4 + 4], "untouched page changed");
            }
        }
        ensure!(last.is_empty() || (pixels == last) == (bytes == 0));
        last = pixels;
    }
    ensure!(gpu.stats().pipeline_builds == 2);
    gpu.request_summary(2, 0, 64)?;
    device.destroy();
    device.poll(wgpu::PollType::Wait {
        submission_index: None,
        timeout: Some(Duration::from_secs(5)),
    })?;
    ensure!(rx.recv_timeout(Duration::from_secs(5))? == wgpu::DeviceLostReason::Destroyed);
    drop(gpu);
    drop(device);
    let mut restored = Session::new(&program(true)?, budget)?;
    ensure!(restored.poll_summary().is_err());
    frame(&mut restored, || shrunk.indirect(None, budget))?;
    check_summary(&mut restored, shrunk)?;
    ensure!(restored.read_rgba8()? == last);
    println!("matched all frames, 64 B summaries and cold recovery");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_transactions_and_limits() -> Result<()> {
        for changes in [
            &[][..],
            &[(4, Page(1, 0))],
            &[(1, Page(1, 0)), (1, Page(2, 0))],
        ] {
            assert!(START.edit(0, changes).is_err());
        }
        for page in [
            Page(0, 0),
            Page(3, 0),
            Page(64, 0),
            Page(u32::MAX, 0),
            Page(1, 256),
        ] {
            assert!(START.edit(0, &[(0, page)]).is_err());
        }
        let updated = START.edit(0, &[(1, Page(1, 0))])?;
        assert!(updated.edit(0, &[(0, Page(2, 0))]).is_err());
        assert!(START.indirect(Some(updated), limits(true)).is_err());
        assert!(!available(wgpu::DownlevelFlags::empty(), limits(true)));
        assert!(START.indirect(None, limits(false)).is_err());
        let full = Scene {
            pages: [Page(32, 255); 4],
            ..START
        };
        assert_eq!(full.summary().len(), 64);
        assert!(
            full.indirect(
                None,
                Budget {
                    max_vertices: 24575,
                    ..limits(true)
                }
            )
            .is_err()
        );
        assert!(matches!(&full.direct()?[0],Command::Write{data,..} if data.len()==65536));
        Ok(())
    }

    #[test]
    fn fixed_programs_and_pass_order() -> Result<()> {
        for indirect in [false, true] {
            let p = program(indirect)?;
            let budget = limits(indirect);
            let bytes = p.validate(budget)?;
            assert!(
                p.validate(Budget {
                    max_resident_bytes: bytes - 1,
                    ..budget
                })
                .is_err()
            );
        }
        let edited = START.edit(0, &[(2, Page(32, 4))])?;
        let commands = edited.indirect(Some(START), limits(true))?;
        assert!(matches!(
            &commands[..],
            [
                Command::Write { buffer: 0, .. },
                Command::Dispatch {
                    groups: [16, 1, 1],
                    ..
                },
                ..
            ]
        ));
        assert_eq!(commands.len(), 6);
        for (i, cmd) in commands[2..].iter().enumerate() {
            assert!(
                matches!(cmd,Command::DrawIndirect{pipeline:1,buffer:2,offset} if *offset==16*i as u64)
            );
        }
        Ok(())
    }
}
