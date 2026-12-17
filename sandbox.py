import subprocess
import sys
from typing import TypedDict # Part of original code

def install_and_import(package_name: str, import_name: str | None = None):
    """Import a package, installing it first if it is missing."""
    # The pip name and import name can differ, e.g. "python-docx" and "docx".
    import_name = import_name or package_name

    try:
        return __import__(import_name)
    except ModuleNotFoundError as error:
        # If an installed package fails to import one of its dependencies,
        # show the original error so it can be diagnosed.
        if error.name != import_name:
            raise

    print(f"Installing {package_name}...")
    subprocess.check_call(
        [sys.executable, "-m", "pip", "install", package_name]
    )
    return __import__(import_name)

# Install LangGraph if needed before importing from it.
install_and_import("langgraph")
from langgraph.graph import StateGraph

# Start of code that uses LangGraph to define a simple state graph.
class AgentState(TypedDict):
    message: str

def greeting_node(state: AgentState) -> AgentState:
    """Turn the incoming name into a greeting."""
    return {"message": f"Hey {state['message']}, how are you today?"}

graph = StateGraph(AgentState)
graph.add_node("greeter", greeting_node)
graph.set_entry_point("greeter")
graph.set_finish_point("greeter")

app = graph.compile()
result = app.invoke({"message": "Barry"})
print(result["message"])