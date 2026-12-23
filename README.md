<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/coursedock-dark.svg">
    <img src="docs/assets/coursedock.svg" width="380" alt="CourseDock">
  </picture>
</p>

<p align="center">
  DATA8014 Teaching Team &middot; The University of Hong Kong
</p>

<p align="center">
  <a href="https://intro.data8014.com/" target="_blank">
    <img alt="Website · intro.data8014.com" src="https://img.shields.io/badge/🌎_Website-intro.data8014.com-blue.svg" height="25" />
  </a>
  <a href="https://b23.tv/2ipUYrU" target="_blank">
    <img alt="Course videos · Bilibili" src="https://img.shields.io/badge/Course_Videos-Bilibili-00A1D6.svg?logo=bilibili&amp;logoColor=white" height="25" />
  </a>
</p>
CourseDock is an agent-friendly course management platform, experimented in HKU DATA8014 in 2026 Fall.

https://github.com/user-attachments/assets/0c7524c0-f63d-4755-9659-981e3966c348

## Quick start

With Node.js 22.13+ and pnpm 10.14.0 installed, run this from a fresh checkout.

```sh
pnpm install --frozen-lockfile && bash tools/dev-fake.sh
```

- **Hardware reference:** DATA8014's Fall 2026 run is served by one AWS EC2 `t3.xlarge` in Hong Kong (4 vCPUs, 16 GiB memory, 100 GB disk, Ubuntu), hosting about 230 students (199 enrolled, 30 auditing) and 9 TAs.

## Docs

The [documentation](docs/README.md) covers the course workflow, from [sharing materials](docs/course-pages.md) to [collecting assignments](docs/assignments.md) and [running exams](docs/exams.md). To host your own course, start with the [deployment guide](docs/deployment.md).

## Skills

The [skills](skills/) give teaching staff's agents step-by-step instructions for common teaching tasks, including [managing accounts](skills/manage-accounts/SKILL.md), [grading assignments](skills/grade-assignments/SKILL.md) and [running an exam](skills/run-exam/SKILL.md).

## Welcome to contribute!

Our current design overfits to data8014 course, hence welcome to contribute.

- **Maintainer:** [Tianzhe Chu](https://tianzhechu.com/)

## Acknowledgements

Our pilot run is generously sponsored by [HKU IDS](https://datascience.hku.hk/), [EasyRouter](https://easyrouter.io/), and [Moonshot AI](https://www.kimi.ai/).

<p align="center">
  <a href="https://datascience.hku.hk/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hku-ids-dark.png">
    <img align="middle" src="docs/assets/hku-ids.png" height="50" alt="HKU IDS">
  </picture></a>
  &emsp;&emsp;
  <a href="https://easyrouter.io/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/easyrouter-lockup-dark.png">
    <img align="middle" src="docs/assets/easyrouter-lockup.png" height="50" alt="EasyRouter">
  </picture></a>
  &emsp;&emsp;
  <a href="https://www.kimi.ai/"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/kimi-lockup-dark.svg">
    <img align="middle" src="docs/assets/kimi-lockup.svg" height="42" alt="Kimi">
  </picture></a>
</p>

## License

CourseDock is released under the [MIT License](LICENSE). The sponsor logos in `docs/assets/` belong to their owners and are not covered by it.
