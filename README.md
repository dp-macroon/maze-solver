# Maze-solver
# TDS ROE Maze Co-Pilot & Universal Lab Agent (v7.0 / v5.0)

Two-file autonomous Co-Pilot suite for the **IIT Madras BS in Data Science — TDS ROE Maze** (`https://tds-network-games.sanand.workers.dev/maze/`).

## Files
| File | Version | Purpose |
| :--- | :---: | :--- |
| `roe_maze_copilot.js` | **v7.0.0** | Browser HUD: loop-proof trap-safe navigation, persistent task DB (`localStorage`), classified explainable AI solver, multi-tab external task manager, ROI priority engine, and live dashboard |
| `roe_lab_agent.py` | **v5.0** | Zero-dependency Python 3 Dual-Mode Lab Agent (Batch + Interactive Investigation) with strict JSON validation, retry/backoff, and token-safe state persistence |

## Installation & Setup (Windows + Chrome)

### 1. Browser Co-Pilot (Chrome)
1. Open the exam page in **Google Chrome**, click **Open the maze**, and allow pop-ups for `tds-network-games.sanand.workers.dev`.
2. Press **`F12`** (or `Ctrl+Shift+I`) → open the **Console** tab.
3. First time only: type `allow pasting` and press **Enter**.
4. Copy all of `roe_maze_copilot.js`, paste it into the Console, and press **Enter**.
5. In the bottom-left **⚡ ROE Co-Pilot v7.0** HUD, open the **Solve** tab → click **Get AI Pipe Token ↗** → paste your personal token → click **Save** and **Test Key**.

### 2. Python Universal Lab Agent (Windows PowerShell)
No `pip install` needed (Python 3.9+ standard library only).
```powershell
$env:AIPIPE_TOKEN="eyJ..."
python roe_lab_agent.py --test   # Verify before the exam
python roe_lab_agent.py          # Leave open during the 45-minute ROE
