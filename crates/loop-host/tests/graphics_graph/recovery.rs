use super::*;
use loop_host::runtime::graphics::graph::GraphSession;
use std::{
    cell::RefCell,
    fs,
    path::Path,
    rc::{Rc, Weak},
};

const TIMEOUT: Duration = Duration::from_secs(5);

fn checkpoint(path: &Path, pages: [u32; 4]) -> Result<()> {
    let mut file = fs::File::create(path)?;
    std::io::Write::write_all(&mut file, &pages.map(|v| u8::try_from(v).unwrap()))?;
    file.sync_all()?;
    Ok(())
}

fn restore(path: &Path) -> Result<[u32; 4]> {
    let bytes: [u8; 4] = fs::read(path)?.try_into().expect("four page intensities");
    Ok(bytes.map(u32::from))
}

fn reject_replacements(adapter: &wgpu::Adapter, graph: &Graph) -> Result<()> {
    for (indirect, storage, reason) in [
        (
            false,
            wgpu::Limits::default().max_storage_buffers_per_shader_stage,
            "indirect commands not granted",
        ),
        (true, 0, "bindings per stage"),
    ] {
        let descriptor = wgpu::DeviceDescriptor {
            required_limits: wgpu::Limits {
                max_storage_buffers_per_shader_stage: storage,
                ..Default::default()
            },
            ..Default::default()
        };
        let (device, queue) = pollster::block_on(adapter.request_device(&descriptor))?;
        let budget = Budget {
            allow_indirect: indirect,
            ..Budget::default()
        };
        let error = graph
            .from_device(budget, device, queue)
            .err()
            .expect("replacement must be refused");
        ensure!(
            format!("{error:#}").contains(reason),
            "unexpected refusal: {error:#}"
        );
    }
    Ok(())
}

fn check_frame(
    session: &mut GraphSession,
    size: [u32; 2],
    pages: [u32; 4],
    history: &mut [[f32; 3]; 4],
) -> Result<Vec<u8>> {
    let pixels = session.read_rgba8()?;
    let expected = reference(size, pages, history, true);
    ensure!(
        pixels.len() == expected.len()
            && pixels
                .iter()
                .zip(expected)
                .all(|(&a, b)| a.abs_diff(b) <= 1),
        "unexpected history or page contents"
    );
    Ok(pixels)
}

// A delayed upload addresses a particular session, never just a numeric page.
struct Publication {
    target: Weak<RefCell<GraphSession>>,
    header: Command,
}

impl Publication {
    fn submit(self) -> Result<bool> {
        let Some(owner) = self.target.upgrade() else {
            return Ok(false);
        };
        owner.borrow_mut().frame(&[self.header])?;
        Ok(true)
    }
}

#[test]
#[ignore = "requires a live Vulkan device"]
fn resume_interrupted_stream() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("pages");

    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..wgpu::InstanceDescriptor::new_without_display_handle()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))?;
    eprintln!("{:?}", adapter.get_info());
    let budget = Budget::default();
    let mut size = [16, 8];
    let mut late: Option<Publication> = None;
    let mut committed = [255, 129, 63, 200];
    checkpoint(&path, committed)?;
    for cycle in 0..=3 {
        let (device, queue) = pollster::block_on(adapter.request_device(&Default::default()))?;
        let (tx, rx) = std::sync::mpsc::channel();
        device.set_device_lost_callback(move |reason, _| {
            let _ = tx.send(reason);
        });
        let mut loss_start = None;
        for destroy in [false, true] {
            if destroy {
                size = if size == [16, 8] { [19, 11] } else { [16, 8] };
            }
            let plan = graph(size[0], size[1], true);
            let owner = Rc::new(RefCell::new(plan.from_device(
                budget,
                device.clone(),
                queue.clone(),
            )?));
            if let Some(publish) = late.take() {
                assert!(!publish.submit()?);
            }
            let mut session = owner.borrow_mut();
            assert_eq!(session.stats().resident_bytes, plan.validate(budget)?);
            assert_eq!(session.stats().submissions, 0);
            assert_eq!(
                session.poll_summary().unwrap_err().to_string(),
                "no summary requested"
            );
            let mut pages = restore(&path)?;
            assert_eq!(pages, committed);
            let writes: Vec<_> = pages
                .iter()
                .enumerate()
                .map(|(i, &v)| write(i as u64, v))
                .collect();
            session.frame(&writes)?;
            let mut history = [[0.; 3]; 4];
            let pixels = check_frame(&mut session, size, pages, &mut history)?;
            let mut cold = plan.open(budget)?;
            cold.frame(&writes)?;
            assert_eq!(pixels, cold.read_rgba8()?);
            drop(cold);
            if cycle == 3 {
                break;
            }

            // Commit one sparse edit, then evict a different page. The replacement
            // payload lands behind a disabled header. Publication is a later batch.
            pages[1] += 7;
            drop(session);
            assert!(
                Publication {
                    target: Rc::downgrade(&owner),
                    header: write(1, pages[1]),
                }
                .submit()?
            );
            let mut session = owner.borrow_mut();
            check_frame(&mut session, size, pages, &mut history)?;
            checkpoint(&path, pages)?;
            committed = pages;
            pages[0] = 0;
            session.frame(&[write(0, 0)])?;
            check_frame(&mut session, size, pages, &mut history)?;
            session.frame(&[Command::Write {
                buffer: 0,
                offset: 4,
                data: vec![17; 4092],
            }])?;
            session.request_summary(2, 0, 4)?;
            drop(session);
            late = Some(Publication {
                target: Rc::downgrade(&owner),
                header: write(0, 17),
            });
            let start = Instant::now();
            if destroy {
                loss_start = Some(start);
                device.destroy();
            }
            device.poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: Some(TIMEOUT),
            })?;
            if destroy {
                assert_eq!(rx.recv_timeout(TIMEOUT)?, wgpu::DeviceLostReason::Destroyed);
            }
            drop(owner);
            let elapsed = start.elapsed();
            eprintln!("cycle {cycle} size {size:?} destroy={destroy} drain and drop {elapsed:?}");
            ensure!(elapsed < TIMEOUT, "retirement timeout");
        }
        drop((device, queue));
        if let Some(start) = loss_start {
            let elapsed = start.elapsed();
            eprintln!("cycle {cycle} through device and queue drop {elapsed:?}");
            ensure!(elapsed < TIMEOUT, "device teardown timeout");
            reject_replacements(&adapter, &graph(size[0], size[1], true))?;
        }
        let hub = instance.generate_report().unwrap().hub;
        for registry in [
            hub.devices,
            hub.queues,
            hub.buffers,
            hub.textures,
            hub.texture_views,
            hub.bind_groups,
            hub.samplers,
            hub.shader_modules,
            hub.bind_group_layouts,
            hub.pipeline_layouts,
            hub.command_buffers,
            hub.command_encoders,
            hub.render_pipelines,
            hub.compute_pipelines,
        ] {
            assert!(
                registry.is_empty(),
                "resource survived cycle {cycle}: {hub:?}"
            );
        }
    }
    Ok(())
}
