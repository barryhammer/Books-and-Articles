from typing import TypedDict
from langgraph.graph import StateGraph

class AgentState(TypedDict):
    message: str


def greeting_node(state: AgentState) -> AgentState:
    """Turn the incoming name into a greeting."""
    return {"message": f"Hey {state['message']}, how are you?"}

graph = StateGraph(AgentState)
graph.add_node("greeter", greeting_node)
graph.set_entry_point("greeter")
graph.set_finish_point("greeter")

app = graph.compile()

result = app.invoke({"message": "Barry"})
print(result["message"])